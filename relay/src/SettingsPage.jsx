import React, { useEffect, useState } from 'react';
import {
  Cpu, Gauge, Layers, RotateCcw, ShieldCheck, SlidersHorizontal, Trash2, X
} from 'lucide-react';
import { Button, ProviderIcon, RouteTable } from './AppLayout.jsx';
import {
  api, factorLabels, hasDuplicate, profileNames, providerName, providers, roleNames, updateRoutes
} from './appHelpers.js';
import {
  dirtySections, lowestQuotaRemaining, providerIds, validateSettingsDraft, withSettingsDefaults
} from './settingsHelpers.js';

const profileDetails = {
  balanced: {
    title: profileNames.balanced,
    hint: 'ให้น้ำหนักความเหมาะกับขั้น โควตา และอัตราสำเร็จอย่างสมดุล'
  },
  fast: {
    title: profileNames.fast,
    hint: 'เน้นความเร็วที่วัดได้จริง เหมาะกับงานที่กำลังรอผลอยู่'
  },
  cheap: {
    title: profileNames.cheap,
    hint: 'เลือกตัวที่โควตาเหลือมากและต้นทุนต่ำก่อน เพื่อเก็บโควตาตัวหลักไว้'
  }
};

const modelRoles = [
  ['default', 'ค่าเริ่มต้นของ AI'],
  ['plan', roleNames.plan],
  ['implement', 'ลงมือทำ'],
  ['review', roleNames.review],
  ['check', 'ตรวจงานย่อย']
];
const modelIdLimit = 120;

const navSections = [
  { key: 'routing', label: 'AI และการจ่ายงาน', hint: 'โหมดเลือก AI และตัวอย่างจัดอันดับ', icon: SlidersHorizontal },
  { key: 'models', label: 'โมเดล', hint: 'เลือกรุ่นแยกตาม AI และบทบาท', icon: Cpu },
  { key: 'workflow', label: 'การทำงานและทีม', hint: 'แก้โค้ด รีวิว งานย่อย และทำพร้อมกัน', icon: Layers },
  { key: 'limits', label: 'โควตา แชต และงบ', hint: 'กันโควตา เพดานแชต และงบประมาณ', icon: Gauge },
  { key: 'system', label: 'ระบบและความต่อเนื่อง', hint: 'ลองซ้ำ รอโควตา และรีสตาร์ทอัตโนมัติ', icon: ShieldCheck }
];

function SwitchRow({ id, checked, disabled, onChange, title, description }) {
  return <div className="setting-toggle">
    <div className="setting-toggle-copy">
      <label htmlFor={id}>{title}</label>
      {description ? <p id={id + '-help'} className="muted">{description}</p> : null}
    </div>
    <input
      id={id}
      type="checkbox"
      role="switch"
      className="settings-switch"
      checked={checked}
      disabled={disabled}
      aria-describedby={description ? id + '-help' : undefined}
      onChange={event => onChange(event.target.checked)}
    />
  </div>;
}

function ScoreBars({ row }) {
  return <span className="score-bars" title={Object.entries(row.parts).map(([key, value]) => factorLabels[key] + ' ' + value).join(' · ')}>
    {Object.entries(row.parts).map(([key, value]) => <i key={key} style={{ height: Math.max(8, value * 100) + '%' }} />)}
  </span>;
}

function ProviderStatusStrip({ quotas }) {
  return <div className="settings-ai-strip" aria-label="สถานะ AI ที่เชื่อมต่อ">
    {providerIds.map(id => {
      const info = quotas?.[id];
      const remaining = lowestQuotaRemaining(info);
      const ready = Boolean(info?.ready);
      return <div key={id} className={'settings-ai-pill' + (ready ? ' ready' : ' off')}>
        <ProviderIcon id={id} size={15} />
        <span className="settings-ai-pill-copy">
          <strong>{providerName(id)}</strong>
          <small>{ready ? (remaining != null ? `พร้อม · เหลือ ${remaining}%` : 'พร้อมใช้งาน') : 'ยังไม่เชื่อมต่อ'}</small>
        </span>
      </div>;
    })}
  </div>;
}

function RoutingPreview({ refreshKey, stale }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api('/routing/preview').then(
      result => { if (live) { setData(result); setError(''); } },
      failure => { if (live) setError(failure.message); }
    );
    return () => { live = false; };
  }, [refreshKey]);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">กำลังโหลดตัวอย่างการจัดอันดับ…</p>;
  const enough = data.stats.filter(item => item.n >= data.minSamples).length;
  const ranks = providerIds.map((_, index) => 'อันดับ ' + (index + 1));

  return <div className="routing-preview">
    <div className="routing-preview-head">
      <h3 id="routing-preview-title">ถ้าสั่งงานตอนนี้ Relay จะเลือก</h3>
      {stale ? <span className="settings-pill warn">บันทึกเพื่ออัปเดตตัวอย่าง</span> : null}
    </div>
    <div className="table-scroll">
      <table className="steps" role="table" aria-labelledby="routing-preview-title">
        <thead role="rowgroup"><tr role="row">
          <th role="columnheader" scope="col">ขั้น</th>
          {ranks.map(rank => <th key={rank} role="columnheader" scope="col">{rank}</th>)}
        </tr></thead>
        <tbody role="rowgroup">{Object.entries(roleNames).map(([role, label]) => {
          const { ranking, skipped } = data.roles[role];
          return <tr key={role} role="row">
            <th role="rowheader" scope="row">{label}</th>
            {ranks.map((rank, index) => <td key={rank} role="cell" className={index === 0 ? 'wrap' : undefined}>
              <span className="routing-rank-label" aria-hidden="true">{rank}</span>
              {ranking[index] ? <span className="routing-rank-item">
                <ProviderIcon id={ranking[index].provider} size={13} />
                <strong>{providerName(ranking[index].provider)}</strong>
                <span className="routing-score">{ranking[index].score}</span>
                <ScoreBars row={ranking[index]} />
              </span> : index ? '–' : 'ไม่มี AI ที่พร้อมใช้'}
              {index === 0 && ranking[0]?.reason ? <small>{ranking[0].reason}</small> : null}
              {index === 0 && skipped.length ? <small>ข้าม: {skipped.map(item => providerName(item.provider) + ' (' + item.reason + ')').join(', ')}</small> : null}
            </td>)}
          </tr>;
        })}</tbody>
      </table>
    </div>
    <p className="muted">แท่งเล็กๆ คือคะแนนย่อย (เหมาะกับขั้น · โควตา · อัตราสำเร็จ · ความเร็ว · ต้นทุน) ชี้เพื่อดูตัวเลข · สถิติจริงใช้แล้ว {enough}/{data.stats.length} คู่ AI/ขั้น</p>
  </div>;
}

function ModelSettings({ models, quotas, onChange, onClearProvider, saving }) {
  const [suggestions, setSuggestions] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api('/models', 'GET', undefined, { signal, cache: 'no-store' }).then(
      result => { if (!signal.aborted) setSuggestions(result ?? {}); },
      () => { if (!signal.aborted) setSuggestions({}); }
    );
    return () => controller.abort();
  }, []);

  const suggestionsByProvider = Object.fromEntries(providerIds.map(id => {
    const list = Array.isArray(suggestions?.[id]) ? suggestions[id] : [];
    const validIds = list.filter(model => typeof model === 'string' && model.length > 0 && model.length <= modelIdLimit);
    return [id, [...new Set(validIds)]];
  }));

  return <section className="settings-stack" aria-labelledby="model-settings-title">
    <header className="settings-section-head">
      <h2 id="model-settings-title">รุ่นโมเดลของแต่ละ AI</h2>
      <p className="muted" id="model-settings-help">เลือกจากรายการแนะนำหรือพิมพ์ชื่อรุ่นเอง เว้นว่างเพื่อให้ระบบเลือกอัตโนมัติ (หากตั้ง "ค่าเริ่มต้นของ AI" ไว้ บทบาทที่เว้นว่างจะใช้รุ่นนั้นแทน)</p>
    </header>
    {suggestions === null ? <div className="muted" role="status">กำลังโหลดรายชื่อโมเดลแนะนำจากผู้ให้บริการ…</div> : null}
    <div className="model-cards">
      {providerIds.map(id => {
        const name = providerName(id);
        const list = suggestionsByProvider[id];
        const listId = 'model-list-' + id;
        const info = quotas?.[id];
        const providerModels = models?.[id] ?? {};
        const configuredCount = Object.values(providerModels).filter(Boolean).length;
        const defaultModel = providerModels.default || '';

        return <div key={id} className="settings-card model-card">
          <div className="model-card-head">
            <span className="model-provider">
              <ProviderIcon id={id} size={16} />
              <strong>{name}</strong>
              <span className={'settings-pill' + (info?.ready ? ' ok' : '')}>
                {info?.ready ? (info.mode || 'พร้อมใช้งาน') : 'ยังไม่เชื่อมต่อ'}
              </span>
              {list.length > 0 ? <span className="settings-pill subtle">แนะนำ {list.length} รุ่น</span> : null}
            </span>
            {configuredCount > 0 ? <button type="button" className="text-action" disabled={saving} onClick={() => onClearProvider(id)}>
              ล้างเป็นอัตโนมัติ ({configuredCount})
            </button> : null}
          </div>
          <div className="model-role-grid">
            {modelRoles.map(([role, label]) => {
              const value = providerModels[role] ?? '';
              const placeholder = role !== 'default' && defaultModel ? `ใช้ค่าเริ่มต้น (${defaultModel})` : 'อัตโนมัติ';
              return <div key={role} className="model-role-field">
                <label htmlFor={`model-${id}-${role}`}>{label}</label>
                <div className="input-clear-wrap">
                  <input
                    id={`model-${id}-${role}`}
                    type="text"
                    aria-label={name + ' · ' + label}
                    placeholder={placeholder}
                    list={list.length ? listId : undefined}
                    value={value}
                    maxLength={modelIdLimit}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    readOnly={saving}
                    onChange={event => onChange(id, role, event.target.value)}
                  />
                  {value && !saving ? <button
                    type="button"
                    className="input-clear-btn"
                    aria-label={`ล้างรุ่นของ ${name} · ${label}`}
                    onClick={() => onChange(id, role, '')}
                  ><X size={13} aria-hidden="true" /></button> : null}
                </div>
              </div>;
            })}
          </div>
          {list.length > 0 ? <datalist id={listId}>
            {list.map(model => <option key={model} value={model} />)}
          </datalist> : null}
        </div>;
      })}
    </div>
  </section>;
}

export default function SettingsPage({ initial: storedSettings, changed, quotas, staleWorktrees = 0, onCleanupDone, onDirty }) {
  const initial = withSettingsDefaults(storedSettings);
  const [draft, setDraft] = useState(initial);
  const [notice, setNotice] = useState(null);
  const [saving, setSaving] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [pruneNote, setPruneNote] = useState(null);
  const [staleCount, setStaleCount] = useState(staleWorktrees);
  const [section, setSection] = useState('routing');
  useEffect(() => { setStaleCount(staleWorktrees); }, [staleWorktrees]);

  const sectionDirty = dirtySections(draft, initial);
  const dirtyCount = Object.values(sectionDirty).filter(Boolean).length;
  const dirty = dirtyCount > 0;
  const duplicate = hasDuplicate(draft.routes);
  const { team, concurrency, routing, budget, auto } = draft;

  const updateDraft = updater => {
    setNotice(null);
    setDraft(updater);
  };
  const setRouting = (key, value) => updateDraft(current => ({ ...current, routing: { ...current.routing, [key]: value } }));
  const setAuto = (key, value) => updateDraft(current => ({ ...current, auto: { ...current.auto, [key]: value } }));
  const setBudget = (key, value) => updateDraft(current => ({ ...current, budget: { ...current.budget, [key]: value } }));
  const setTeam = (key, value) => updateDraft(current => ({ ...current, team: { ...current.team, [key]: value } }));
  const setConcurrency = (key, value) => updateDraft(current => ({ ...current, concurrency: { ...current.concurrency, [key]: value } }));

  function setModel(provider, role, value) {
    updateDraft(current => {
      const models = { ...current.models };
      const roles = { ...models[provider] };
      if (value === '') delete roles[role];
      else roles[role] = value;
      if (Object.keys(roles).length) models[provider] = roles;
      else delete models[provider];
      return { ...current, models };
    });
  }

  function clearProviderModels(provider) {
    updateDraft(current => {
      const models = { ...current.models };
      delete models[provider];
      return { ...current, models };
    });
  }

  function setProviderLimit(id, value) {
    updateDraft(current => {
      const perProvider = { ...current.concurrency.perProvider };
      if (value === '') delete perProvider[id];
      else perProvider[id] = Number(value);
      return { ...current, concurrency: { ...current.concurrency, perProvider } };
    });
  }

  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  async function submit(event) {
    event.preventDefault();
    if (saving || !dirty) return;
    const problem = validateSettingsDraft(draft);
    if (problem) {
      setSection(problem.section);
      setNotice({ text: problem.message, error: true });
      return;
    }
    setNotice(null);
    setSaving(true);
    try {
      const saved = await api('/settings', 'PUT', draft);
      changed(saved);
      const next = withSettingsDefaults(saved);
      if (!saved.concurrency && JSON.stringify(concurrency) !== JSON.stringify(initial.concurrency)) {
        setDraft({ ...next, concurrency });
        setNotice({ text: 'เซิร์ฟเวอร์ยังไม่ยืนยันการบันทึกค่าการทำงานพร้อมกัน', error: true });
        return;
      }
      setDraft(next);
      setNotice({ text: 'บันทึกการตั้งค่าเรียบร้อยแล้ว' });
    } catch (error) {
      setNotice({ text: error.message, error: true });
    } finally {
      setSaving(false);
    }
  }

  async function runCleanupStale() {
    if (pruning) return;
    setPruneNote(null);
    setPruning(true);
    try {
      const result = await api('/jobs/cleanup-stale', 'POST', {});
      setStaleCount(result.staleWorktrees ?? result.remaining ?? 0);
      setPruneNote({
        text: result.cleaned
          ? `ล้าง worktree และ branch เก่าแล้ว ${result.cleaned} งาน` + (result.failed?.length ? ` (ไม่สำเร็จ ${result.failed.length} งาน)` : '')
          : 'ไม่มี worktree หรือ branch เก่าที่ต้องล้าง',
        error: Boolean(result.failed?.length)
      });
      await onCleanupDone?.();
    } catch (error) {
      setPruneNote({ text: error.message, error: true });
    } finally {
      setPruning(false);
    }
  }

  const routeTable = <RouteTable
    routes={draft.routes}
    quotas={quotas}
    label="การมอบหมายงาน"
    onChange={(role, index, value) => updateDraft(current => ({ ...current, routes: updateRoutes(current.routes, role, index, value) }))}
  />;

  const show = key => section === key;

  return <form className="settings-layout" onSubmit={submit} noValidate>
    <nav className="card settings-nav" aria-label="หมวดการตั้งค่า">
      {navSections.map(({ key, label, hint, icon: Icon }) => {
        const isDirty = sectionDirty[key];
        return <button
          key={key}
          type="button"
          aria-current={section === key ? 'page' : undefined}
          onClick={() => setSection(key)}
        >
          <span className="settings-nav-row">
            <Icon size={16} aria-hidden="true" />
            <strong>{label}</strong>
            {isDirty ? <span className="settings-dirty-dot" title="มีการแก้ไขที่ยังไม่บันทึก" aria-label="มีการแก้ไขที่ยังไม่บันทึก" /> : null}
          </span>
          <small>{hint}</small>
        </button>;
      })}
    </nav>

    <label className="settings-section-select">หมวดการตั้งค่า
      <select value={section} onChange={event => setSection(event.target.value)}>
        {navSections.map(({ key, label }) => <option key={key} value={key}>{label}{sectionDirty[key] ? ' •' : ''}</option>)}
      </select>
    </label>

    <div className="card settings">
      {show('routing') ? <section className="settings-stack" aria-labelledby="routing-title">
        <header className="settings-section-head">
          <h2 id="routing-title">AI และการจ่ายงาน</h2>
          <p className="muted">กำหนดวิธีที่ Relay เลือก AI ให้แต่ละขั้น (วางแผน, Backend, Frontend และรีวิว)</p>
        </header>

        <ProviderStatusStrip quotas={quotas} />

        <div className="choice-grid" role="group" aria-label="โหมดการจ่ายงาน">
          <button
            type="button"
            className={'choice-card' + (routing.mode === 'auto' ? ' active' : '')}
            aria-pressed={routing.mode === 'auto'}
            onClick={() => setRouting('mode', 'auto')}
          >
            <strong>อัตโนมัติ (แนะนำ)</strong>
            <small>ให้คะแนนจากความถนัด โควตา อัตราสำเร็จ ความเร็ว และเลี่ยงให้ AI รีวิวงานตัวเอง</small>
          </button>
          <button
            type="button"
            className={'choice-card' + (routing.mode === 'fixed' ? ' active' : '')}
            aria-pressed={routing.mode === 'fixed'}
            onClick={() => setRouting('mode', 'fixed')}
          >
            <strong>กำหนดเองตามตาราง</strong>
            <small>เลือกตัวหลักและตัวสำรองเองในแต่ละขั้น เหมาะเมื่ออยากคุม AI ตายตัว</small>
          </button>
        </div>

        {routing.mode === 'auto' ? <>
          <div className="settings-card">
            <h3>โปรไฟล์การจัดอันดับ</h3>
            <div className="choice-grid three" role="group" aria-label="โปรไฟล์การจ่ายงาน">
              {Object.entries(profileDetails).map(([id, item]) => <button
                key={id}
                type="button"
                className={'choice-card compact' + (routing.profile === id ? ' active' : '')}
                aria-pressed={routing.profile === id}
                onClick={() => setRouting('profile', id)}
              >
                <strong>{item.title}</strong>
                <small>{item.hint}</small>
              </button>)}
            </div>
            <div className="settings-grid compact-top">
              <div className="settings-field">
                <label htmlFor="routing-min-samples">เริ่มใช้สถิติจริงเมื่อมีข้อมูลอย่างน้อย (ครั้ง/AI/ขั้น)</label>
                <input
                  id="routing-min-samples"
                  type="number"
                  required
                  min={1}
                  max={50}
                  value={routing.minSamples}
                  onChange={event => setRouting('minSamples', Number(event.target.value))}
                />
                <small>ต่ำกว่าจำนวนนี้จะใช้ค่าตั้งต้นของระบบ (ช่วง 1–50 ครั้ง)</small>
              </div>
            </div>
          </div>

          <RoutingPreview
            refreshKey={JSON.stringify(initial.routing) + JSON.stringify(initial.reserve)}
            stale={sectionDirty.routing || sectionDirty.limits}
          />

          <details className="advanced">
            <summary>ตารางกำหนดเอง (เก็บไว้ใช้เมื่อสลับไปโหมดกำหนดเอง)</summary>
            {routeTable}
          </details>
        </> : <div className="settings-card">
          <h3>ตารางกำหนด AI ตัวหลักและตัวสำรอง</h3>
          <p className="muted">Relay ใช้ตัวหลักก่อน หากยังไม่เชื่อมต่อ โควตาต่ำกว่าที่กันไว้ หรือทำงานไม่สำเร็จ จะสลับไปตัวสำรอง</p>
          {routeTable}
          {duplicate ? <p className="error">ห้ามเลือก AI ตัวหลักและตัวสำรองซ้ำกันในขั้นเดียวกัน</p> : null}
        </div>}
      </section> : null}

      {show('models') ? <ModelSettings
        models={draft.models}
        quotas={quotas}
        onChange={setModel}
        onClearProvider={clearProviderModels}
        saving={saving}
      /> : null}

      {show('workflow') ? <section className="settings-stack" aria-labelledby="workflow-title">
        <header className="settings-section-head">
          <h2 id="workflow-title">การทำงานและทีม</h2>
          <p className="muted">ควบคุมวิธีแก้โค้ด จุดหยุดรออนุมัติ การแบ่งงานย่อย และจำนวนงานที่รันพร้อมกัน</p>
        </header>

        <div className="settings-card">
          <h3>การแก้โค้ด การอนุมัติ และรอบรีวิว</h3>
          <SwitchRow
            id="setting-agent-edits"
            checked={draft.agentEdits !== false}
            disabled={saving}
            onChange={value => updateDraft(current => ({ ...current, agentEdits: value }))}
            title="ให้ AI แก้ไฟล์โดยตรงใน worktree ของงาน"
            description="รองรับ Claude Code, Codex และ Antigravity (เห็นทั้ง repo แก้ไฟล์ใหญ่ได้แม่นยำกว่า) ส่วน Gemini API ส่งผลเป็น JSON"
          />
          <SwitchRow
            id="setting-after-plan"
            checked={draft.approvals?.afterPlan === true}
            disabled={saving}
            onChange={value => updateDraft(current => ({ ...current, approvals: { ...current.approvals, afterPlan: value } }))}
            title="หยุดรออนุมัติแผนก่อนลงมือแก้โค้ดทุกงาน"
            description="เปิดเมื่ออยากตรวจแผนและรายการไฟล์ก่อนทุกครั้ง (Task Card รายงานสามารถขออนุมัติเองได้แม้ปิดตัวนี้)"
          />
          <div className="settings-grid compact-top">
            <div className="settings-field">
              <label htmlFor="setting-max-rounds">จำนวนรอบแก้ตามผลรีวิวสูงสุด</label>
              <input
                id="setting-max-rounds"
                type="number"
                required
                min={0}
                max={6}
                disabled={saving}
                value={draft.maxRounds}
                onChange={event => updateDraft(current => ({ ...current, maxRounds: Number(event.target.value) }))}
              />
              <small>0 = รีวิวอย่างเดียวไม่แก้ซ้ำอัตโนมัติ · แนะนำ 2–3 รอบ (สูงสุด 6)</small>
            </div>
          </div>
        </div>

        <div className="settings-card">
          <h3>การแบ่งงานย่อย (โหมดทีม)</h3>
          <p className="muted">สำหรับงานระดับกลางและงานยาก ผู้วางแผนจะแบ่งเป็นงานย่อยของแต่ละฝั่ง โดยชิ้นที่ไม่ต้องรอกันจะรันพร้อมกันได้</p>
          <div className="settings-grid">
            <div className="settings-field">
              <label htmlFor="team-mode">โหมดแบ่งงานย่อยอัตโนมัติ</label>
              <select id="team-mode" value={team.mode} disabled={saving} onChange={event => setTeam('mode', event.target.value)}>
                <option value="auto">อัตโนมัติตามความยาก</option>
                <option value="off">ปิด (ทำทั้งฝั่งรวดเดียว)</option>
              </select>
              <small>หาก Task Card ระบุ subtasks มาเอง ระบบยังรันตามการ์ดเสมอ</small>
            </div>
            <div className="settings-field">
              <label htmlFor="team-max-subtasks">งานย่อยสูงสุดต่อฝั่ง</label>
              <input
                id="team-max-subtasks"
                type="number"
                required
                min={2}
                max={6}
                disabled={saving || team.mode === 'off'}
                value={team.maxSubtasks}
                onChange={event => setTeam('maxSubtasks', Number(event.target.value))}
              />
              <small>ช่วง 2–6 ชิ้นต่อฝั่ง (Backend / Frontend)</small>
            </div>
            <div className="settings-field">
              <label htmlFor="team-parallel">งานย่อยที่ทำพร้อมกันต่อฝั่ง</label>
              <select id="team-parallel" value={team.parallel} disabled={saving} onChange={event => setTeam('parallel', Number(event.target.value))}>
                <option value={1}>1 ชิ้น (ทำทีละชิ้นตามลำดับ)</option>
                <option value={2}>2 ชิ้น (ค่าเริ่มต้น)</option>
                <option value={3}>3 ชิ้น</option>
              </select>
              <small>ปรับลดอัตโนมัติตามจำนวน AI ที่พร้อมใช้งาน</small>
            </div>
            <div className="settings-field">
              <label htmlFor="team-check">ให้หัวหน้าตรวจงานย่อยเมื่อไร</label>
              <select id="team-check" value={team.check} disabled={saving} onChange={event => setTeam('check', event.target.value)}>
                <option value="always">ตรวจทุกงานย่อย (ค่าเริ่มต้น)</option>
                <option value="hard">ตรวจเฉพาะงานที่ประเมินว่ายาก</option>
                <option value="off">ข้ามการตรวจงานย่อย</option>
              </select>
              <small>ถ้าข้าม จะใช้การรีวิวรวมตอนท้ายเป็นตัวตัดสินแทน</small>
            </div>
          </div>
        </div>

        <div className="settings-card">
          <h3>การทำงานพร้อมกัน (Concurrency)</h3>
          <div className="settings-grid">
            <div className="settings-field">
              <label htmlFor="concurrency-max-jobs">จำนวนงานสูงสุดที่ทำพร้อมกัน</label>
              <select
                id="concurrency-max-jobs"
                value={concurrency.maxJobs}
                disabled={saving}
                onChange={event => setConcurrency('maxJobs', Number(event.target.value))}
              >
                <option value={1}>1 งาน (ทำทีละงาน)</option>
                {[2, 3, 4].map(count => <option key={count} value={count}>{count} งาน</option>)}
              </select>
              <small>งานใน repo เดียวกันที่ไฟล์ทับกันจะรอคิวให้อัตโนมัติ</small>
            </div>
          </div>
          <SwitchRow
            id="concurrency-plan-ahead"
            checked={concurrency.planAhead}
            disabled={saving}
            onChange={value => setConcurrency('planAhead', value)}
            title="วางแผนงานถัดไปล่วงหน้า"
            description="เริ่มวางแผนงานถัดไปในคิวระหว่างที่งานปัจจุบันกำลังทดสอบหรือรีวิว"
          />
          <fieldset className="provider-limits">
            <legend>เพดานการเรียกพร้อมกันต่อ AI</legend>
            <p id="provider-limit-help" className="muted">เว้นว่างหากไม่ต้องการจำกัดจำนวนการเรียกพร้อมกันของ AI ตัวนั้น</p>
            <div className="settings-grid four-col">
              {providerIds.map(id => <div key={id} className="settings-field">
                <label htmlFor={`concurrency-${id}`} className="provider-field-label">
                  <ProviderIcon id={id} size={14} />{providers[id].name}
                </label>
                <input
                  id={`concurrency-${id}`}
                  type="number"
                  min={1}
                  step={1}
                  value={concurrency.perProvider[id] ?? ''}
                  disabled={saving}
                  aria-describedby="provider-limit-help"
                  placeholder="ไม่จำกัด"
                  onChange={event => setProviderLimit(id, event.target.value)}
                />
              </div>)}
            </div>
          </fieldset>
        </div>
      </section> : null}

      {show('limits') ? <section className="settings-stack" aria-labelledby="limits-title">
        <header className="settings-section-head">
          <h2 id="limits-title">โควตา แชต และงบประมาณ</h2>
          <p className="muted">กำหนดขอบเขตการใช้โควตา เพดานแชตรายวัน และงบประมาณเพื่อควบคุมค่าใช้จ่าย</p>
        </header>

        <div className="settings-card">
          <h3>กันโควตาไว้สำหรับขั้นรีวิว (%)</h3>
          <p className="muted">ในขั้นวางแผน Backend และ Frontend ระบบจะข้าม AI ที่โควตาเหลือต่ำกว่าค่านี้ เพื่อเก็บโควตาไว้ใช้รีวิว (0–99%)</p>
          <div className="settings-grid four-col">
            {providerIds.map(id => {
              const remaining = lowestQuotaRemaining(quotas?.[id]);
              return <div key={id} className="settings-field">
                <label htmlFor={`reserve-${id}`} className="provider-field-label">
                  <ProviderIcon id={id} size={14} />{providers[id].name}
                </label>
                <input
                  id={`reserve-${id}`}
                  type="number"
                  required
                  min={0}
                  max={99}
                  disabled={saving}
                  value={draft.reserve[id] ?? 10}
                  onChange={event => updateDraft(current => ({
                    ...current,
                    reserve: { ...current.reserve, [id]: Number(event.target.value) }
                  }))}
                />
                <small>{remaining != null ? `เหลือตอนนี้ ${remaining}%` : (quotas?.[id]?.ready ? 'พร้อมใช้งาน' : 'ยังไม่เชื่อมต่อ')}</small>
              </div>;
            })}
          </div>
          <div className="settings-grid compact-top">
            <div className="settings-field">
              <label htmlFor="gemini-daily-limit">เพดานคำขอ Gemini API ต่อวัน (0 = ใช้ค่าเริ่มต้น 1,500)</label>
              <input
                id="gemini-daily-limit"
                type="number"
                required
                min={0}
                max={1_000_000}
                disabled={saving}
                value={draft.geminiDailyLimit}
                onChange={event => updateDraft(current => ({ ...current, geminiDailyLimit: Number(event.target.value) }))}
              />
              <small>นับเฉพาะคำขอ Gemini API ที่ส่งผ่าน Relay ตามวันเวลา Pacific</small>
            </div>
          </div>
        </div>

        <div className="settings-card">
          <h3>เพดานแชตต่อวัน (เวลาไทย)</h3>
          <p className="muted">ตั้งเพดานแยกสำหรับแชตปกติและโหมดถามหลาย AI · ใส่ 0 เพื่อปิดการใช้งานโหมดนั้นชั่วคราว</p>
          <div className="settings-grid">
            <div className="settings-field">
              <label htmlFor="chat-daily-limit">แชตปกติ (ข้อความ/วัน)</label>
              <input
                id="chat-daily-limit"
                type="number"
                required
                min={0}
                max={1_000_000}
                disabled={saving}
                value={draft.chatDailyLimit}
                onChange={event => updateDraft(current => ({ ...current, chatDailyLimit: Number(event.target.value) }))}
              />
              <small>ค่าเริ่มต้น 50 ข้อความ/วัน · รีเซ็ตเที่ยงคืนเวลาไทย</small>
            </div>
            <div className="settings-field">
              <label htmlFor="chat-panel-daily-limit">โหมดถามหลาย AI (ครั้งเรียกโมเดล/วัน)</label>
              <input
                id="chat-panel-daily-limit"
                type="number"
                required
                min={0}
                max={1_000_000}
                disabled={saving}
                value={draft.chatPanelDailyLimit}
                onChange={event => updateDraft(current => ({ ...current, chatPanelDailyLimit: Number(event.target.value) }))}
              />
              <small>1 คำถามใช้ 2N + 1 ครั้ง (เช่น 4 AI ใช้ 9 ครั้ง) · ค่าเริ่มต้น 100</small>
            </div>
          </div>
        </div>

        <div className="settings-card">
          <h3>งบประมาณควบคุม (USD)</h3>
          <p className="muted">เมื่อยอดถึงงบ Relay จะหยุดงานและรออนุมัติก่อนเรียก AI ต่อ · ใส่ 0 หากไม่จำกัด</p>
          <div className="settings-grid">
            <div className="settings-field">
              <label htmlFor="budget-per-job">งบต่องาน (USD)</label>
              <input
                id="budget-per-job"
                type="number"
                required
                min={0}
                max={10000}
                step="0.01"
                disabled={saving}
                value={budget.perJobUsd}
                onChange={event => setBudget('perJobUsd', Number(event.target.value))}
              />
              <small>Task Card ตั้งงบเฉพาะงานได้ด้วย routing.budget_usd</small>
            </div>
            <div className="settings-field">
              <label htmlFor="budget-daily">งบต่อวัน (USD)</label>
              <input
                id="budget-daily"
                type="number"
                required
                min={0}
                max={10000}
                step="0.01"
                disabled={saving}
                value={budget.dailyUsd}
                onChange={event => setBudget('dailyUsd', Number(event.target.value))}
              />
              <small>นับยอดรวมทุกงานในวันเดียวกันตามเวลาไทย</small>
            </div>
          </div>
          <SwitchRow
            id="budget-count-sub"
            checked={budget.countSubscription !== false}
            disabled={saving}
            onChange={value => setBudget('countSubscription', value)}
            title="นับมูลค่าเทียบ API ของงานที่ใช้แพ็กเกจ Subscription ด้วย"
            description="หากปิด จะนับเฉพาะค่าใช้จ่ายที่จ่ายจริงผ่าน API Key เท่านั้น"
          />
        </div>
      </section> : null}

      {show('system') ? <section className="settings-stack" aria-labelledby="system-title">
        <header className="settings-section-head">
          <h2 id="system-title">ระบบและความต่อเนื่อง</h2>
          <p className="muted">ตั้งค่าการกู้คืนงานเมื่อ AI ติดขัด และการรีสตาร์ท Relay หลังอัปเดตโค้ดตัวเอง</p>
        </header>

        <div className="settings-card">
          <h3>การทำงานต่อเนื่อง (โหมดอัตโนมัติ)</h3>
          <p className="muted">ช่วยให้สั่งงานครั้งเดียวแล้ว Relay จัดการต่อจนเสร็จ ผลงานยังคงอยู่บน branch แยกให้ตรวจก่อน merge เสมอ</p>
          <SwitchRow
            id="auto-all-providers"
            checked={auto.allProviders}
            disabled={saving}
            onChange={value => setAuto('allProviders', value)}
            title="ลอง AI ตัวอื่นที่เชื่อมต่ออยู่เมื่อตัวหลักและตัวสำรองทำไม่ได้"
            description="ช่วยลดโอกาสงานค้างในโหมดกำหนดเองเมื่อตัวที่เลือกไว้ติดโควตาหรือขัดข้อง"
          />
          <div className="settings-grid three-col compact-top">
            <div className="settings-field">
              <label htmlFor="auto-wait-minutes">รอโควตากลับมาได้นานสุด (นาที)</label>
              <input
                id="auto-wait-minutes"
                type="number"
                required
                min={0}
                max={600}
                disabled={saving}
                value={auto.waitMinutes}
                onChange={event => setAuto('waitMinutes', Number(event.target.value))}
              />
              <small>ใส่ 0 หากไม่ต้องการรอ (สูงสุด 600 นาที)</small>
            </div>
            <div className="settings-field">
              <label htmlFor="auto-retries">ลองขั้นที่ล้มใหม่ (ครั้ง)</label>
              <input
                id="auto-retries"
                type="number"
                required
                min={0}
                max={5}
                disabled={saving}
                value={auto.retries}
                onChange={event => setAuto('retries', Number(event.target.value))}
              />
              <small>จำนวนครั้งที่ลองใหม่เมื่อทุก AI ล้ม (0–5)</small>
            </div>
            <div className="settings-field">
              <label htmlFor="auto-max-job-minutes">เวลาสูงสุดต่องาน (นาที)</label>
              <input
                id="auto-max-job-minutes"
                type="number"
                required
                min={10}
                max={1440}
                disabled={saving}
                value={auto.maxJobMinutes}
                onChange={event => setAuto('maxJobMinutes', Number(event.target.value))}
              />
              <small>ไม่รวมเวลารอคุณอนุมัติ (10–1440 นาที)</small>
            </div>
          </div>
        </div>

        <div className="settings-card">
          <div className="model-card-head">
            <h3>การดูแลพื้นที่ Git Worktree</h3>
            <span className={'settings-pill' + (staleCount > 0 ? ' warn' : ' ok')}>
              {staleCount > 0 ? `พบ ${staleCount} งานที่ล้างได้` : 'พื้นที่สะอาด ไม่มีงานค้าง'}
            </span>
          </div>
          <p className="muted">ล้างเฉพาะงานที่ merge แล้ว, ล้มเหลว หรือถูกยกเลิกเท่านั้น — งานที่ยังไม่ merge จะถูกเก็บไว้ปลอดภัยเสมอ</p>
          <div className="settings-grid">
            <div className="settings-field">
              <label htmlFor="cleanup-auto-prune-days">ล้าง worktree และ branch เก่าอัตโนมัติหลังจบงาน (วัน)</label>
              <input
                id="cleanup-auto-prune-days"
                type="number"
                required
                min={0}
                max={365}
                disabled={saving}
                value={draft.cleanup.autoPruneDays}
                onChange={event => updateDraft(current => ({
                  ...current,
                  cleanup: { ...current.cleanup, autoPruneDays: Number(event.target.value) }
                }))}
              />
              <small>ใส่ 0 เพื่อปิดการล้างอัตโนมัติ · ค่าเริ่มต้น 7 วัน (ช่วง 0–365)</small>
            </div>
          </div>
          <div className="action-row">
            <Button icon={Trash2} disabled={pruning || staleCount === 0} onClick={runCleanupStale}>
              {pruning ? 'กำลังล้าง worktree…' : `ล้าง worktree/branch เก่าตอนนี้${staleCount > 0 ? ` (${staleCount})` : ''}`}
            </Button>
          </div>
          {pruneNote ? <p role="status" className={pruneNote.error ? 'error' : 'success'}>{pruneNote.text}</p> : null}
        </div>

        <div className="settings-card">
          <h3>การอัปเดต Relay อัตโนมัติ</h3>
          <SwitchRow
            id="self-update-auto-restart"
            checked={draft.selfUpdate.autoRestart}
            disabled={saving}
            onChange={value => updateDraft(current => ({ ...current, selfUpdate: { ...current.selfUpdate, autoRestart: value } }))}
            title="รีสตาร์ท Relay อัตโนมัติหลัง merge งานที่แก้ server หรือ MCP"
            description="Relay จะตรวจ syntax และรอให้งานที่กำลังทำเสร็จทั้งหมดก่อนรีสตาร์ทเสมอ"
          />
        </div>
      </section> : null}

      <div className={'form-actions save-bar' + (dirty ? ' dirty' : '')}>
        {notice ? <span role="status" className={notice.error ? 'error' : 'success'}>{notice.text}</span> :
          duplicate ? <span role="status" className="error">ตารางกำหนดเองมี AI ซ้ำในขั้นเดียวกัน</span> :
          dirty ? <span role="status" className="warn-text">มีการแก้ไขที่ยังไม่บันทึก ({dirtyCount} หมวด)</span> :
          <span className="muted">การตั้งค่าล่าสุดบันทึกแล้ว</span>}
        <span className="spacer" />
        {dirty ? <Button disabled={saving} onClick={() => { setDraft(initial); setNotice(null); }}>
          <RotateCcw size={14} aria-hidden="true" /> ยกเลิกการแก้
        </Button> : null}
        <button className="button primary" type="submit" disabled={saving || !dirty || duplicate}>
          {saving ? 'กำลังบันทึก…' : 'บันทึกการตั้งค่า'}
        </button>
      </div>
    </div>
  </form>;
}
