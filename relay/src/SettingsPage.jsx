import React, { useEffect, useState } from 'react';
import { Button, ProviderIcon, RouteTable } from './AppLayout.jsx';
import { api, factorLabels, hasDuplicate, providerName, providers, roleNames, updateRoutes } from './appHelpers.js';

const profileNames = { balanced: 'สมดุล', fast: 'เร็วที่สุด', cheap: 'ประหยัดที่สุด' };
const profileHints = {
  balanced: 'สมดุล: ให้น้ำหนักความเหมาะกับขั้น โควตา และอัตราสำเร็จเป็นหลัก',
  fast: 'เร็วที่สุด: ให้น้ำหนักความเร็วที่วัดได้จริงมากขึ้น เหมาะเมื่อมีคนรอผล',
  cheap: 'ประหยัดที่สุด: เลือก AI ที่โควตาเหลือมากและต้นทุนต่ำก่อน เก็บโควตาของตัวที่เหลือน้อยไว้'
};

function ScoreBars({ row }) {
  return <span className="score-bars" title={Object.entries(row.parts).map(([key, value]) => factorLabels[key] + ' ' + value).join(' · ')}>
    {Object.entries(row.parts).map(([key, value]) => <i key={key} style={{ height: Math.max(8, value * 100) + '%' }} />)}
  </span>;
}

// What automatic routing would choose for each role right now, from the saved settings.
function RoutingPreview({ refreshKey }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api('/routing/preview').then(result => { if (live) { setData(result); setError(''); } }, failure => { if (live) setError(failure.message); });
    return () => { live = false; };
  }, [refreshKey]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">กำลังโหลดตัวอย่างการเลือก…</p>;
  const enough = data.stats.filter(item => item.n >= data.minSamples).length;
  const ranks = ['อันดับ 1', 'อันดับ 2', 'อันดับ 3'];
  return <div className="routing-preview">
    <h3 id="routing-preview-title">ถ้าสั่งงานตอนนี้ Relay จะเลือก</h3>
    <div className="table-scroll"><table className="steps" role="table" aria-labelledby="routing-preview-title">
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
            {ranking[index] ? <><strong>{providerName(ranking[index].provider)}</strong> {ranking[index].score} <ScoreBars row={ranking[index]} /></> : index ? '–' : 'ไม่มี AI ที่พร้อมใช้'}
            {index === 0 && ranking[0]?.reason ? <small>{ranking[0].reason}</small> : null}
            {index === 0 && skipped.length ? <small>ข้าม: {skipped.map(item => providerName(item.provider) + ' (' + item.reason + ')').join(', ')}</small> : null}</td>)}
        </tr>;
      })}</tbody>
    </table></div>
    <p className="muted">แท่งสีเล็กๆ คือคะแนนย่อย (เหมาะกับขั้น · โควตา · อัตราสำเร็จ · ความเร็ว · ต้นทุน) เอาเมาส์ชี้เพื่อดูตัวเลข ข้อมูลที่ใช้: {data.stats.length} คู่ AI/ขั้นที่เคยทำ มี {enough} คู่ที่ข้อมูลพอให้ใช้สถิติจริง ที่เหลือใช้ค่าตั้งต้น คำนวณจากค่าที่บันทึกแล้ว</p>
  </div>;
}

const modelRoles = [
  ['default', 'ค่าเริ่มต้นของ AI'],
  ['plan', roleNames.plan],
  ['implement', 'ลงมือทำ'],
  ['review', roleNames.review],
  ['check', 'ตรวจงานย่อย']
];
const modelProviderIds = ['claudecode', 'codex', 'gemini'];
const modelIdLimit = 120;

function ModelSettings({ models, onChange, saving }) {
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

  const suggestionsByProvider = Object.fromEntries(modelProviderIds.map(id => {
    const list = Array.isArray(suggestions?.[id]) ? suggestions[id] : [];
    const validIds = list.filter(model => typeof model === 'string' && model.length > 0 && model.length <= modelIdLimit);
    return [id, [...new Set(validIds)]];
  }));
  return <section className="model-settings" aria-labelledby="model-settings-title">
    <h2 id="model-settings-title">โมเดล</h2>
    <p className="muted" id="model-settings-help">เลือกจากรายการแนะนำหรือพิมพ์ชื่อโมเดลเอง ล้างช่องเพื่อกลับเป็นอัตโนมัติ
      บทบาทที่ตั้งเป็นอัตโนมัติจะใช้ค่าเริ่มต้นของ AI ถ้าตั้งไว้</p>
    <div className="model-list-status muted" role="status">
      {suggestions === null ? 'กำลังโหลดรายชื่อโมเดลแนะนำ…' :
        Object.values(suggestionsByProvider).every(list => list.length === 0) ? 'ยังไม่มีรายการแนะนำ พิมพ์ชื่อโมเดลเองได้' : null}
    </div>
    <table className="model-table" role="table" aria-labelledby="model-settings-title" aria-describedby="model-settings-help">
      <thead role="rowgroup"><tr role="row">
        <th role="columnheader" scope="col">AI</th>
        {modelRoles.map(([role, label]) => <th key={role} role="columnheader" scope="col">{label}</th>)}
      </tr></thead>
      <tbody role="rowgroup">{modelProviderIds.map(id => {
        const name = providerName(id);
        const list = suggestionsByProvider[id];
        const listId = 'model-list-' + id;
        return <tr role="row" key={id}>
          <th role="rowheader" scope="row"><span className="model-provider"><ProviderIcon id={id} size={15} />{name}</span></th>
          {modelRoles.map(([role, label]) => <td key={role} role="cell">
            <span className="model-role-label" aria-hidden="true">{label}</span>
            <input type="text" aria-label={name + ' · ' + label} placeholder="อัตโนมัติ"
              list={list.length ? listId : undefined} value={models?.[id]?.[role] ?? ''}
              maxLength={modelIdLimit} autoComplete="off" autoCapitalize="none" spellCheck={false}
              readOnly={saving} onChange={event => onChange(id, role, event.target.value)} />
          </td>)}
        </tr>;
      })}</tbody>
    </table>
    {modelProviderIds.map(id => <datalist key={id} id={'model-list-' + id}>
      {suggestionsByProvider[id].map(model => <option key={model} value={model} />)}
    </datalist>)}
  </section>;
}

function ConcurrencySettings({ concurrency, setConcurrency, setProviderLimit, saving }) {
  return <section className="concurrency-settings" aria-labelledby="concurrency-title">
    <h2 id="concurrency-title">การทำงานพร้อมกัน</h2>
    <label className="settings-field concurrency-max">จำนวนงานสูงสุดที่ทำพร้อมกัน
      <select value={concurrency.maxJobs} disabled={saving}
        onChange={event => setConcurrency('maxJobs', Number(event.target.value))}>
        <option value={1}>1 งาน (ทำทีละงาน)</option>
        {[2, 3, 4].map(count => <option key={count} value={count}>{count} งาน</option>)}
      </select>
    </label>
    <label className="checkbox concurrency-plan">
      <input type="checkbox" role="switch" className="settings-switch" checked={concurrency.planAhead} disabled={saving}
        aria-describedby="plan-ahead-help" onChange={event => setConcurrency('planAhead', event.target.checked)} />
      วางแผนงานถัดไปล่วงหน้า
    </label>
    <p id="plan-ahead-help" className="muted">ให้ Relay เริ่มวางแผนงานถัดไประหว่างที่งานก่อนหน้ากำลังทดสอบหรือรีวิว</p>
    <fieldset className="provider-limits">
      <legend>เพดานการเรียกพร้อมกันต่อ AI</legend>
      <p id="provider-limit-help" className="muted">เว้นว่างหากไม่ต้องการตั้งเพดานให้ AI ตัวนั้น</p>
      <div className="settings-grid">
        {Object.entries(providers).map(([id, provider]) => <label key={id}>{provider.name}
          <input type="number" min={1} step={1} value={concurrency.perProvider[id] ?? ''} disabled={saving}
            aria-describedby="provider-limit-help" placeholder="ไม่ระบุ"
            onChange={event => setProviderLimit(id, event.target.value)} />
        </label>)}
      </div>
    </fieldset>
  </section>;
}

function withSettingsDefaults(settings) {
  const team = settings.team;
  return {
    ...settings,
    models: settings.models ?? {},
    concurrency: {
      maxJobs: settings.concurrency?.maxJobs ?? 1,
      planAhead: settings.concurrency?.planAhead ?? true,
      perProvider: settings.concurrency?.perProvider ?? {}
    },
    selfUpdate: {
      ...settings.selfUpdate,
      autoRestart: settings.selfUpdate?.autoRestart === true
    },
    team: {
      ...team,
      mode: team?.mode ?? 'auto',
      maxSubtasks: team?.maxSubtasks ?? 4,
      parallel: team?.parallel ?? 2,
      check: team?.check ?? 'always'
    }
  };
}

export default function SettingsPage({ initial: storedSettings, changed, quotas, onDirty }) {
  const initial = withSettingsDefaults(storedSettings);
  const [draft, setDraft] = useState(initial);
  const [notice, setNotice] = useState(null);
  const [saving, setSaving] = useState(false);
  const [section, setSection] = useState('routing');
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const duplicate = hasDuplicate(draft.routes);
  const setAuto = (key, value) => setDraft(current => ({ ...current, auto: { ...current.auto, [key]: value } }));
  const setBudget = (key, value) => setDraft(current => ({ ...current, budget: { ...current.budget, [key]: value } }));
  function setModel(provider, role, value) {
    setNotice(null);
    setDraft(current => {
      const models = { ...current.models };
      const roles = { ...models[provider] };
      if (value === '') delete roles[role];
      else roles[role] = value;
      if (Object.keys(roles).length) models[provider] = roles;
      else delete models[provider];
      return { ...current, models };
    });
  }
  const { team, concurrency } = draft;
  function setConcurrency(key, value) {
    setNotice(null);
    setDraft(current => ({ ...current, concurrency: { ...current.concurrency, [key]: value } }));
  }
  function setProviderLimit(id, value) {
    setNotice(null);
    setDraft(current => {
      const perProvider = { ...current.concurrency.perProvider };
      if (value === '') delete perProvider[id];
      else perProvider[id] = Number(value);
      return { ...current, concurrency: { ...current.concurrency, perProvider } };
    });
  }
  const setTeam = (key, value) => setDraft(current => ({ ...current, team: { ...current.team, [key]: value } }));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  async function submit(event) {
    event.preventDefault();
    if (saving || !dirty || duplicate) return;
    if (Object.values(concurrency.perProvider).some(value => !Number.isSafeInteger(value) || value < 1)) {
      setSection('concurrency');
      setNotice({ text: 'เพดานต่อ AI ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป หรือเว้นว่าง', error: true });
      return;
    }
    setNotice(null); setSaving(true);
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
      setNotice({ text: 'บันทึกการตั้งค่าแล้ว' });
    } catch (error) { setNotice({ text: error.message, error: true }); }
    finally { setSaving(false); }
  }
  const routing = draft.routing || { mode: 'auto', profile: 'balanced', minSamples: 5 };
  const setRouting = (key, value) => setDraft(current => ({ ...current, routing: { ...routing, [key]: value } }));
  const table = <RouteTable routes={draft.routes} quotas={quotas} label="การมอบหมายงาน" onChange={(role, index, value) => setDraft(current => ({ ...current, routes: updateRoutes(current.routes, role, index, value) }))} />;
  const sections = [['routing', 'การจ่ายงาน', 'Relay เลือก AI ให้แต่ละขั้นอย่างไร'], ['models', 'โมเดล', 'เลือกโมเดลแยกตาม AI และบทบาท'],
    ['concurrency', 'การทำงานพร้อมกัน', 'จำนวนงาน วางแผนล่วงหน้า และเพดานต่อ AI'],
    ['quota', 'โควตาและรอบแก้', 'กันโควตาไว้ใช้รีวิว และจำนวนรอบแก้'],
    ['edit', 'การแก้โค้ดและอนุมัติ', 'ให้ AI แก้ไฟล์เอง และจุดหยุดรออนุมัติ'], ['budget', 'งบ', 'หยุดรออนุมัติเมื่อถึงงบ'],
    ['auto', 'ทำงานต่อเนื่อง', 'ลองซ้ำ รอโควตา และเวลาสูงสุด'], ['self-update', 'อัปเดต Relay', 'ตั้งค่าการรีสตาร์ทหลัง merge']];
  const show = key => section === key;
  return <form className={'settings-layout' + (show('models') ? ' show-models' : '')} onSubmit={submit}>
    <nav className="card settings-nav" aria-label="หมวดการตั้งค่า">{sections.map(([key, label, hint]) =>
      <button key={key} type="button" aria-current={section === key ? 'page' : undefined} onClick={() => setSection(key)}><strong>{label}</strong><small>{hint}</small></button>)}</nav>
    <label className="settings-section-select">หมวดการตั้งค่า
      <select value={section} onChange={event => setSection(event.target.value)}>
        {sections.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    <div className="card settings">
    {show('routing') ? <>
    <h2>การจ่ายงาน</h2>
    <div className="filters" aria-label="โหมดการจ่ายงาน">
      <button type="button" aria-pressed={routing.mode === 'auto'} onClick={() => setRouting('mode', 'auto')}>อัตโนมัติ (Relay เลือกให้)</button>
      <button type="button" aria-pressed={routing.mode === 'fixed'} onClick={() => setRouting('mode', 'fixed')}>กำหนดเอง</button>
    </div>
    {routing.mode === 'auto' ? <>
      <p className="muted">Relay ให้คะแนน AI ทุกตัวที่พร้อมใช้ในแต่ละขั้น แล้วเลือกตัวที่คะแนนสูงสุด ไม่ต้องเรียก AI ช่วยเลือก จึงไม่เสียโควตา ตัวที่เหลือเรียงเป็นตัวสำรองตามลำดับคะแนน คะแนนมาจากความเหมาะกับขั้นนั้น โควตาที่เหลือ อัตราสำเร็จและความเร็วจริง ต้นทุน และขั้นรีวิวจะเลี่ยง AI ที่เขียนโค้ดงานนั้น</p>
      <div className="settings-grid">
        <label>โปรไฟล์<select value={routing.profile} onChange={event => setRouting('profile', event.target.value)}>
          {Object.entries(profileNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label>ใช้สถิติจริงเมื่อมีข้อมูลอย่างน้อย (ครั้งต่อ AI ต่อขั้น)<input type="number" required min="1" max="50" value={routing.minSamples} onChange={event => setRouting('minSamples', Number(event.target.value))} /></label>
      </div>
      <p className="muted">{profileHints[routing.profile]}</p>
      <RoutingPreview refreshKey={JSON.stringify(initial.routing) + JSON.stringify(initial.reserve)} />
      <details className="advanced"><summary>ตารางกำหนดเอง (ใช้เมื่อเลือกโหมดกำหนดเอง)</summary>{table}</details>
    </> : <>
      <p className="muted">Relay ใช้ตัวหลักก่อน ถ้าตัวหลักยังไม่เชื่อมต่อ โควตาต่ำกว่าที่กันไว้ หรือเรียกไม่สำเร็จ จะเปลี่ยนไปใช้ตัวสำรอง</p>
      {table}
    </>}
    </> : null}
    {show('models') ? <ModelSettings models={draft.models} onChange={setModel} saving={saving} /> : null}
    {show('concurrency') ? <ConcurrencySettings concurrency={concurrency} setConcurrency={setConcurrency}
      setProviderLimit={setProviderLimit} saving={saving} /> : null}
    {show('quota') ? <>
    <h2>โควตาและรอบแก้</h2>
    <p className="muted">ในขั้นวางแผน Backend และ Frontend Relay จะข้าม AI ที่โควตาคงเหลือต่ำกว่าค่านี้ เพื่อเก็บโควตาไว้ใช้ในขั้นรีวิว หลอดโควตาจะมีเส้นบอกระดับนี้</p>
    <div className="settings-grid">
      {Object.entries(providers).map(([id, model]) => <label key={id}>กันโควตา {model.name} (%)<input type="number" required min="0" max="99" value={draft.reserve[id]} onChange={event => setDraft({ ...draft, reserve: { ...draft.reserve, [id]: Number(event.target.value) } })} /></label>)}
      <label>เพดาน Gemini ต่อวัน (0 = ยังไม่ระบุ)<input type="number" required min="0" max="1000000" value={draft.geminiDailyLimit} onChange={event => setDraft({ ...draft, geminiDailyLimit: Number(event.target.value) })} /></label>
      <label>จำนวนรอบแก้สูงสุด<input type="number" required min="0" max="6" value={draft.maxRounds} onChange={event => setDraft({ ...draft, maxRounds: Number(event.target.value) })} /></label>
    </div>
    </> : null}
    {show('edit') ? <>
    <h2>การแก้โค้ดและการอนุมัติ</h2>
    <label className="checkbox"><input type="checkbox" checked={draft.agentEdits !== false} onChange={event => setDraft({ ...draft, agentEdits: event.target.checked })} />ให้ Claude Code และ Codex แก้ไฟล์เองใน worktree ของงาน (เห็นทั้ง repo แก้ไฟล์ใหญ่ได้ตรงจุด) Gemini ยังส่งผลเป็น JSON</label>
    <label className="checkbox"><input type="checkbox" checked={draft.approvals?.afterPlan} onChange={event => setDraft({ ...draft, approvals: { ...draft.approvals, afterPlan: event.target.checked } })} />ทุกงาน: หยุดให้ฉันอนุมัติแผนก่อนลงมือแก้โค้ด</label>
    <h2 className="section-gap">ทำงานเป็นทีม</h2>
    <p className="muted">ผู้วางแผนประเมินความยากของงาน งานง่ายทำรวดเดียว งานระดับกลางและงานยากจะแบ่งเป็นงานย่อยของแต่ละฝั่ง งานย่อยที่ไม่ต้องรอกันทำพร้อมกันได้</p>
    <div className="settings-grid">
      <label>แบ่งงานย่อย
        <select value={team.mode} onChange={event => setTeam('mode', event.target.value)}>
          <option value="auto">อัตโนมัติตามความยาก</option>
          <option value="off">ปิด ทำทั้งฝั่งรวดเดียว</option>
        </select>
      </label>
      <label>งานย่อยสูงสุดต่อฝั่ง<input type="number" required min="2" max="6" disabled={team.mode === 'off'} value={team.maxSubtasks}
        onChange={event => setTeam('maxSubtasks', Number(event.target.value))} /></label>
      <div className="settings-field">
        <label htmlFor="team-parallel">งานย่อยที่ทำพร้อมกันต่อฝั่ง</label>
        <select id="team-parallel" aria-describedby="team-parallel-help" value={team.parallel}
          onChange={event => setTeam('parallel', Number(event.target.value))}>
          <option value={1}>1</option>
          <option value={2}>2 (ค่าเริ่มต้น)</option>
          <option value={3}>3</option>
        </select>
        <small id="team-parallel-help">เลือก 1 เพื่อทำงานทีละชิ้นตามลำดับเหมือนเดิม</small>
      </div>
      <div className="settings-field">
        <label htmlFor="team-check">ให้หัวหน้าตรวจงานย่อยเมื่อไร</label>
        <select id="team-check" aria-describedby="team-check-help" value={team.check}
          onChange={event => setTeam('check', event.target.value)}>
          <option value="always">ตรวจทุกงานย่อย (ค่าเริ่มต้น)</option>
          <option value="hard">ตรวจเฉพาะงานที่ประเมินว่ายาก</option>
          <option value="off">ข้ามการตรวจงานย่อย</option>
        </select>
        <small id="team-check-help">เมื่อข้ามการตรวจงานย่อย ให้รีวิวรวมตอนท้ายตัดสิน</small>
      </div>
    </div>
    </> : null}
    {show('budget') ? <>
    <h2>งบ</h2>
    <p className="muted">เมื่อถึงงบ Relay จะหยุดงานและรอคุณอนุมัติก่อนเรียก AI ต่อ ใส่ 0 ถ้าไม่จำกัด Task Card ตั้งงบเฉพาะงานได้ด้วย routing.budget_usd</p>
    <div className="settings-grid">
      <label>งบต่องาน (USD)<input type="number" required min="0" max="10000" step="0.01" value={draft.budget?.perJobUsd ?? 0} onChange={event => setBudget('perJobUsd', Number(event.target.value))} /></label>
      <label>งบต่อวัน (USD)<input type="number" required min="0" max="10000" step="0.01" value={draft.budget?.dailyUsd ?? 0} onChange={event => setBudget('dailyUsd', Number(event.target.value))} /></label>
    </div>
    <label className="checkbox"><input type="checkbox" checked={draft.budget?.countSubscription !== false} onChange={event => setBudget('countSubscription', event.target.checked)} />นับมูลค่าเทียบ API ของงานที่ใช้ subscription ด้วย (ถ้าไม่ติ๊ก นับเฉพาะเงินที่จ่ายจริงผ่าน API)</label>
    </> : null}
    {show('auto') ? <>
    <h2>ทำงานต่อเนื่อง (โหมดอัตโนมัติ)</h2>
    <p className="muted">สั่งครั้งเดียวแล้วให้ Relay จัดการจนจบ: ลอง AI ตัวอื่นเมื่อทำไม่ได้ รอโควตาแทนการหยุด ลองขั้นที่ล้มใหม่ และส่ง error จากการทดสอบให้ AI แก้จนผ่านหรือครบจำนวนรอบ ผลงานยังอยู่บน branch ให้คุณตรวจก่อน merge เสมอ</p>
    <label className="checkbox"><input type="checkbox" checked={draft.auto.allProviders} onChange={event => setAuto('allProviders', event.target.checked)} />ถ้าตัวหลักและตัวสำรองทำไม่ได้ ให้ลอง AI ตัวอื่นที่เชื่อมต่ออยู่</label>
    <div className="settings-grid">
      <label>รอโควตากลับมาได้นานสุด (นาที, 0 = ไม่รอ)<input type="number" required min="0" max="600" value={draft.auto.waitMinutes} onChange={event => setAuto('waitMinutes', Number(event.target.value))} /></label>
      <label>ลองขั้นที่ล้มใหม่ (ครั้ง)<input type="number" required min="0" max="5" value={draft.auto.retries} onChange={event => setAuto('retries', Number(event.target.value))} /></label>
      <label>เวลาสูงสุดต่องาน (นาที)<input type="number" required min="10" max="1440" value={draft.auto.maxJobMinutes} onChange={event => setAuto('maxJobMinutes', Number(event.target.value))} /></label>
    </div>
    </> : null}
    {show('self-update') ? <>
    <h2>อัปเดต Relay</h2>
    <label className="checkbox">
      <input type="checkbox" role="switch" className="settings-switch" checked={draft.selfUpdate.autoRestart}
        aria-describedby="auto-restart-help" onChange={event => {
          const autoRestart = event.target.checked;
          setDraft(current => ({ ...current, selfUpdate: { ...current.selfUpdate, autoRestart } }));
        }} />
      รีสตาร์ท Relay อัตโนมัติหลัง merge งานที่แก้ server
    </label>
    <p id="auto-restart-help" className="muted">การตั้งค่านี้มีผลกับงานที่แก้ server หรือ MCP และ Relay จะรอให้งานค้างเสร็จทั้งหมดก่อนรีสตาร์ทเสมอ</p>
    </> : null}
    <div className={'form-actions save-bar' + (dirty ? ' dirty' : '')}>
      {notice ? <span role="status" className={notice.error ? 'error' : 'success'}>{notice.text}</span> :
        dirty ? <span role="status" className="warn-text">มีการแก้ที่ยังไม่บันทึก</span> : <span className="muted">บันทึกแล้ว</span>}
      <span className="spacer" />
      {dirty ? <Button disabled={saving} onClick={() => { setDraft(initial); setNotice(null); }}>ยกเลิกการแก้</Button> : null}
      <button className="button primary" type="submit" disabled={saving || !dirty || duplicate}>บันทึกการตั้งค่า</button></div>
    </div>
  </form>;
}
