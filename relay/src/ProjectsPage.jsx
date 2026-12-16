import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Ellipsis, FolderGit2, FolderOpen, FolderPlus, GitBranch, Plus, RefreshCw, Search, Trash, TriangleExclamationPoint } from 'lucide-react';
import AddProjectModal from './AddProjectModal.jsx';
import { Button } from './AppLayout.jsx';
import { api, busyStatuses, dateTime, samePath } from './appHelpers.js';
import { getJobStatusBadge, statusLabels } from './jobBadge.js';

// Notes the AIs read on every job in this project: how to run it, conventions, things to avoid.
function NotesEditor({ project, updated }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  async function save() {
    setError('');
    try { updated(await api('/projects/' + project.id, 'PUT', { notes: text })); setEditing(false); }
    catch (error) { setError(error.message); }
  }
  if (!editing) return <div className="checks-list">
    <strong>บันทึกของโปรเจกต์</strong>{project.notes ? <p className="preline notes-text">{project.notes}</p> : <span> · ยังไม่มี</span>}
    <div><button type="button" className="link" onClick={() => { setText(project.notes || ''); setEditing(true); }}>{project.notes ? 'แก้บันทึก' : 'เขียนบันทึกให้ AI'}</button></div>
  </div>;
  return <div className="checks-editor">
    <label>บันทึกที่ AI อ่านทุกงานในโปรเจกต์นี้ เช่น วิธีรัน ข้อตกลงในโค้ด สิ่งที่ห้ามทำ
      <textarea rows={5} maxLength={4000} value={text} placeholder={'แอป Flask รันด้วย run_web_app.bat พอร์ต 6001\nข้อมูลรูปอยู่ใน Report Images (ห้ามแก้)\nใช้ธีมพาสเทล รองรับธีมมืด'} onChange={event => setText(event.target.value)} /></label>
    {error ? <p role="alert" className="error">{error}</p> : null}
    <div className="action-row"><Button primary onClick={save}>บันทึก</Button><Button onClick={() => setEditing(false)}>ยกเลิก</Button></div>
  </div>;
}

function ChecksEditor({ project, updated }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const checks = project.checks || [];
  async function save() {
    setError('');
    try { updated(await api('/projects/' + project.id, 'PUT', { checks: text.split('\n') })); setEditing(false); }
    catch (error) { setError(error.message); }
  }
  if (!editing) return <div className="checks-list">
    <strong>คำสั่งทดสอบ</strong>{checks.length ? checks.map(command => <code key={command}>{command}</code>) :
      <span> · ยังไม่ได้ตั้ง (ใช้ npm test / build ถ้ามี)</span>}
    <div><button type="button" className="link" onClick={() => { setText(checks.join('\n')); setEditing(true); }}>{checks.length ? 'แก้คำสั่ง' : 'ตั้งคำสั่งทดสอบ'}</button></div>
  </div>;
  return <div className="checks-editor">
    <label>คำสั่งทดสอบ บรรทัดละ 1 คำสั่ง (รันในโฟลเดอร์งาน ถ้า exit code ไม่ใช่ 0 ถือว่าไม่ผ่าน)
      <textarea rows={3} value={text} placeholder={'python -m py_compile webapp/app.py\npython -m pytest -q'} onChange={event => setText(event.target.value)} /></label>
    {error ? <p role="alert" className="error">{error}</p> : null}
    <div className="action-row"><Button primary onClick={save}>บันทึก</Button><Button onClick={() => setEditing(false)}>ยกเลิก</Button></div>
  </div>;
}

function ProjectDetail({ project, info, projectJobs, createJob, removed, select, updated }) {
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  const detailRef = useRef(null);
  const latest = projectJobs.at(-1);
  const running = projectJobs.some(job => busyStatuses.has(job.status));

  async function open() {
    setError('');
    try { await api('/projects/' + project.id + '/open', 'POST'); }
    catch (error) { setError(error.message); }
  }

  async function remove() {
    if (running || removing) return;
    if (!confirm('เอา "' + project.name + '" ออกจากรายการ? ไฟล์และ Git repo ในโฟลเดอร์จะไม่ถูกลบ')) return;
    setError('');
    setRemoving(true);
    try {
      await api('/projects/' + project.id, 'DELETE', {});
      removed(project.id, detailRef.current?.contains(document.activeElement));
    } catch (error) {
      setError(error.message);
    } finally {
      setRemoving(false);
    }
  }

  return <article ref={detailRef} className="card projects-detail-pane" aria-labelledby="project-detail-title">
    <header className="project-detail-header">
      <div className="project-head">
        <span className="provider-icon project-icon"><FolderGit2 size={24} aria-hidden="true" /></span>
        <div>
          <h2 id="project-detail-title">{project.name}</h2>
          <p className="project-detail-path">{project.path}</p>
        </div>
      </div>
      <div className="action-row project-detail-actions">
        <Button primary icon={Plus} onClick={createJob} disabled={removing || Boolean(info && !info.ok)}>สร้างงาน</Button>
        <Button icon={FolderOpen} onClick={open}>เปิดโฟลเดอร์</Button>
        <details className="project-actions-menu" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }}>
          <summary className="button"><Ellipsis size={18} aria-hidden="true" />จัดการ</summary>
          <div className="project-actions-menu-content">
            <Button danger icon={Trash} onClick={remove} disabled={running}
              aria-disabled={removing || undefined} title={running ? 'มีงานที่กำลังทำอยู่' : undefined}>
              {removing ? 'กำลังเอาออก…' : 'เอาออก'}
            </Button>
            {running ? <p className="muted">มีงานที่กำลังทำอยู่</p> : null}
          </div>
        </details>
      </div>
    </header>
    {error ? <p role="alert" className="error">{error}</p> : null}
    <section className="project-detail-section project-git">
      <h3>สถานะ Git ในเครื่อง</h3>
      {info?.ok ? <>
        <p className="repo-info project-git-status"><GitBranch size={15} aria-hidden="true" /> <code>{info.branch}</code>
          {info.uncommitted === 0 ? <span>ไม่มีไฟล์ที่ยังไม่ commit</span> : null}</p>
        <p className="project-commit"><span>Commit ล่าสุด</span> <code>{info.base}</code> {info.subject}</p>
        {info.uncommitted > 0 ? <p className="project-dirty-warning warn-text">
          <TriangleExclamationPoint size={16} aria-hidden="true" /> ยังไม่ commit {info.uncommitted} ไฟล์
        </p> : null}
      </> : info ? <p className="repo-info bad">{info.error}</p> : <p className="muted" role="status">กำลังตรวจ repo…</p>}
    </section>
    <section className="project-detail-section">
      <h3>งานล่าสุด</h3>
      <p className="project-jobs">{latest ? <>
        <button type="button" className="link" onClick={() => select(latest.id)}>{latest.title}</button>
        <span className={'status ' + getJobStatusBadge(latest).status}>{getJobStatusBadge(latest).label}</span>
        <span>งานทั้งหมด {projectJobs.length} งาน</span>
      </> : 'ยังไม่มีงานในโปรเจกต์นี้'}</p>
    </section>
    <ChecksEditor project={project} updated={saved => updated(saved, 'checks')} />
    <NotesEditor project={project} updated={saved => updated(saved, 'notes')} />
    <details className="memory project-collapsible">
      <summary>งานล่าสุดที่ AI จำได้ ({project.memory?.length ?? 0})</summary>
      {project.memory?.length ? <ul>
        {project.memory.slice(0, 5).map(item => <li key={item.jobId}><strong>{item.title}</strong> · {statusLabels[item.status]} · {dateTime(item.at)}
          {item.summary ? <small>{item.summary}</small> : null}</li>)}
      </ul> : <p className="muted">ยังไม่มีงานที่ AI จำไว้</p>}
    </details>
  </article>;
}

export default function ProjectsPage({ projects, jobs, createJob, added, removed, select, updated,
  searchQuery, setSearchQuery, visibleProjects, selectedProject, setSelectedProjectId }) {
  const [addOpen, setAddOpen] = useState(false);
  const addProjectButtonRef = useRef(null);
  const projectListRef = useRef(null);
  const [folder, setFolder] = useState('');
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [needsInit, setNeedsInit] = useState(null);
  const [statusRefresh, setStatusRefresh] = useState(0);
  const [statusResult, setStatusResult] = useState(null);
  const repoTargets = JSON.stringify(projects.map(project => [project.id, project.path]).sort());
  const statuses = statusResult?.targets === repoTargets ? statusResult.entries : {};
  const refreshing = projects.length > 0 && (statusResult?.targets !== repoTargets || statusResult.refresh !== statusRefresh);
  const jobsByProject = useMemo(() => new Map(projects.map(project => [
    project.id, jobs.filter(job => samePath(job.repo, project.path))
  ])), [projects, jobs]);

  useEffect(() => {
    const targets = JSON.parse(repoTargets);
    if (!targets.length) return;
    let current = true;
    async function loadStatuses() {
      const entries = await Promise.all(targets.map(async ([id, repo]) => {
        try { return [id, { ok: true, ...(await api('/repo/check', 'POST', { repo })) }]; }
        catch (error) { return [id, { ok: false, error: error.message }]; }
      }));
      if (current) setStatusResult({ targets: repoTargets, refresh: statusRefresh, entries: Object.fromEntries(entries) });
    }
    void loadStatuses();
    return () => { current = false; };
  }, [repoTargets, statusRefresh]);

  function projectAdded(project) {
    added(project);
    setSelectedProjectId(project.id);
    setSearchQuery('');
  }

  function projectRemoved(id, restoreFocus) {
    if (restoreFocus) {
      const next = projectListRef.current?.querySelector('button[aria-pressed="false"]');
      (next ?? addProjectButtonRef.current)?.focus();
    }
    setSelectedProjectId(current => current === id ? null : current);
    removed(id);
  }

  async function pick() {
    setPicking(true); setError('');
    try { const { path } = await api('/projects/pick', 'POST'); if (path) { setFolder(path); setNeedsInit(null); } }
    catch (error) { setError(error.message); }
    finally { setPicking(false); }
  }
  async function add(event) {
    event.preventDefault();
    if (pending || picking || !folder.trim()) return;
    setPending(true); setError(''); setNotice(''); setNeedsInit(null);
    try {
      const project = await api('/projects', 'POST', { path: folder, name });
      projectAdded(project);
      setNotice('เพิ่ม "' + project.name + '" แล้ว' + (samePath(project.path, folder) ? '' : ' (ใช้ root ของ repo: ' + project.path + ')'));
      setFolder(''); setName('');
    } catch (error) {
      if (error.data?.needsInit) setNeedsInit(error.data); else setError(error.message);
    } finally { setPending(false); }
  }
  async function useParent() {
    setPending(true); setError('');
    try {
      const project = await api('/projects', 'POST', { path: needsInit.folder, name, useParent: true });
      projectAdded(project);
      setNotice('เพิ่ม "' + project.name + '" แล้ว (ใช้ repo ที่ ' + project.path + ')');
      setNeedsInit(null); setFolder(''); setName('');
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }
  async function init() {
    setPending(true); setError('');
    try {
      const project = await api('/projects/init', 'POST', { path: needsInit.folder, name });
      projectAdded(project);
      setNotice('สร้าง Git repo และ commit แรก ' + project.committed + ' ไฟล์แล้ว' + (project.createdIgnore ? ' พร้อมไฟล์ .gitignore' : '') + ' · เพิ่ม "' + project.name + '" แล้ว');
      setNeedsInit(null); setFolder(''); setName('');
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }
  return <>
    <div className="projects-page" inert={addOpen}>
      <header className="projects-toolbar">
        <h2 id="projects-list-title">โปรเจกต์ของคุณ ({projects.length})</h2>
        <div className="projects-toolbar-actions">
          <div className="projects-search">
            <Search size={17} aria-hidden="true" />
            <input type="search" aria-label="ค้นหาโปรเจกต์จากชื่อหรือพาธ" placeholder="ค้นหาชื่อหรือพาธ"
              value={searchQuery} onChange={event => setSearchQuery(event.target.value)} />
          </div>
          <Button ref={addProjectButtonRef} primary icon={FolderPlus} aria-haspopup="dialog"
            onClick={() => { setNotice(''); setAddOpen(true); }}>เพิ่มโปรเจกต์</Button>
          <Button icon={RefreshCw} onClick={() => setStatusRefresh(count => count + 1)}
            disabled={!projects.length || refreshing} aria-busy={refreshing || undefined}>
            {refreshing ? 'กำลังตรวจสถานะ…' : 'ตรวจสถานะใหม่'}
          </Button>
        </div>
      </header>
      {visibleProjects.length ? <div className="projects-split">
        <section className="card projects-list-pane" aria-labelledby="projects-list-title">
          <ul ref={projectListRef} className="projects-list">
            {visibleProjects.map(project => {
              const latest = jobsByProject.get(project.id).at(-1);
              const pathLabel = project.path.length > 48 ? project.path.slice(0, 16) + '…' + project.path.slice(-28) : project.path;
              return <li key={project.id}>
                <button type="button" className="project-row" aria-pressed={project.id === selectedProject.id}
                  onClick={() => setSelectedProjectId(project.id)}>
                  <span className="provider-icon project-icon"><FolderGit2 size={19} aria-hidden="true" /></span>
                  <span className="project-row-main">
                    <strong>{project.name}</strong>
                    <span className="project-row-path" title={project.path}>{pathLabel}</span>
                  </span>
                  {latest ? <span className={'status ' + getJobStatusBadge(latest).status}>{getJobStatusBadge(latest).label}</span> : null}
                </button>
              </li>;
            })}
          </ul>
        </section>
        <ProjectDetail key={selectedProject.id} project={selectedProject} info={statuses[selectedProject.id]}
          projectJobs={jobsByProject.get(selectedProject.id)} createJob={createJob} removed={projectRemoved}
          select={select} updated={updated} />
      </div> : <section className="card empty project-empty-state" role="status">
        <span className="terminal">
          {projects.length ? <Search aria-hidden="true" /> : <FolderGit2 aria-hidden="true" />}
        </span>
        {projects.length ? <>
          <h3>ไม่พบโปรเจกต์</h3>
          <p>ลองค้นหาด้วยชื่อหรือพาธอื่น</p>
        </> : <>
          <h3>ยังไม่มีโปรเจกต์</h3>
          <p>เพิ่มโฟลเดอร์งานที่มีอยู่แล้ว เพื่อให้ AI เข้าไปทำงานต่อได้</p>
        </>}
      </section>}
    </div>
    <AddProjectModal open={addOpen} onClose={() => setAddOpen(false)} returnFocusRef={addProjectButtonRef}
      folder={folder} name={name} onFolderChange={value => { setFolder(value); setNeedsInit(null); }} onNameChange={setName}
      onPick={pick} picking={picking} pending={pending} needsInit={needsInit} onInit={init} onUseParent={useParent}
      onCancelInit={() => setNeedsInit(null)} error={error} notice={notice} onSubmit={add} />
  </>;
}
