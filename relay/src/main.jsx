import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/noto-sans-thai';
import AppLayout, { ProviderIcon } from './AppLayout.jsx';
import {
  activeJobId, activeMonitorJobs, api, formatOverviewJobTime, isEditableTarget, providers, queueStage,
  repoName, samePath, useJobAlerts, useRelayConnection
} from './appHelpers.js';
import OverviewPage from './OverviewPage.jsx';
import JobsPage, { NewJob } from './JobsPage.jsx';
import { isQueueActive, isQueueWaiting, isRunningJob } from './overviewHelpers.js';
import './style.css';

const QuotaPage = lazy(() => import('./QuotaPage.jsx'));
const StatsPage = lazy(() => import('./StatsPage.jsx'));
const ChatPage = lazy(() => import('./ChatPage.jsx'));
const ProjectsPage = lazy(() => import('./ProjectsPage.jsx'));
const SettingsPage = lazy(() => import('./SettingsPage.jsx'));
const JobDetailView = lazy(() => import('./JobDetailView.jsx'));

const PageLoading = () => <div className="card page-loading" role="status">กำลังโหลด…</div>;

function App() {
  const { data, setData, monitor, networkError, setNetworkError, relayRestart,
    onAcceptanceUpdated, onSettingsUpdated, acknowledgeJob } = useRelayConnection();
  const [page, setPage] = useState(() => {
    try { return sessionStorage.getItem('relay.chat.open') === 'true' ? 'chat' : 'queue'; } catch { return 'queue'; }
  });
  useEffect(() => {
    try {
      if (page === 'chat') sessionStorage.setItem('relay.chat.open', 'true');
      else sessionStorage.removeItem('relay.chat.open');
    } catch {}
  }, [page]);
  const [selection, setSelection] = useState(null);
  const [detailTarget, setDetailTarget] = useState(null);
  const [chatDraft, setChatDraft] = useState(null);
  const consumeChatDraft = useCallback(text => setChatDraft(current => current === text ? null : current), []);
  const [filter, setFilter] = useState('all');
  const [dialog, setDialog] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const { snapshot, connection } = monitor;
  useEffect(() => {
    if (!settingsDirty) return;
    const warn = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [settingsDirty]);
  useEffect(() => {
    if (page === 'projects') return;
    setSearchQuery('');
    setSelectedProjectId(null);
  }, [page]);
  useJobAlerts(data?.jobs);
  const leaveSettings = () => !settingsDirty || confirm('ออกจากหน้าตั้งค่าโดยไม่บันทึก?');
  function open(next) { if (next !== page && !leaveSettings()) return; setPage(next); setSelection(null); setDetailTarget(null); }
  function openChatDraft(text) {
    setChatDraft(text);
    open('chat');
  }
  function select(id, kind) {
    if (!leaveSettings()) return;
    setPage('queue');
    setSelection(id);
    setDetailTarget(kind ? { id, kind } : null);
  }
  const openApproval = id => select(id, 'approval');
  const openReview = id => select(id, 'review');
  const openFix = id => select(id, 'fix');
  // Same dialog as the "ทำต่อจากจุดที่ค้าง" button on the job page.
  const resumeJob = id => {
    const target = data?.jobs.find(item => item.id === id);
    if (target) setDialog(target);
  };
  function updateJob(job) {
    setData(previous => previous && ({ ...previous, jobs: [...previous.jobs.filter(item => item.id !== job.id), job].sort((a, b) => a.createdAt - b.createdAt) }));
  }
  function removeJob(id) {
    setData(previous => ({ ...previous, jobs: previous.jobs.filter(item => item.id !== id) }));
    setSelection(null);
  }
  async function refresh() {
    setRefreshing(true);
    try {
      const quotas = await api('/quota/refresh', 'POST');
      setData(previous => previous ? { ...previous, quotas } : previous);
    } catch (error) { setNetworkError(error.message); }
    finally { setRefreshing(false); }
  }
  const jobs = data?.jobs ?? [];
  const projects = data?.projects ?? [];
  const jobsById = new Map(jobs.map(item => [item.id, item]));
  const projectOf = item => projects.find(project => samePath(project.path, item.repo))?.name ||
    (item.repo ? repoName(item.repo) : item.card?.project);
  const addProject = project => setData(previous => ({ ...previous, projects: [...previous.projects.filter(item => item.id !== project.id), project] }));
  const updateProject = (saved, field) => setData(previous => ({ ...previous,
    projects: previous.projects.map(project => project.id === saved.id ? { ...project, [field]: saved[field] } : project)
  }));
  const removeProject = id => setData(previous => ({ ...previous, projects: previous.projects.filter(item => item.id !== id) }));
  const job = jobsById.get(selection);
  const projectName = job && projectOf(job);
  const query = searchQuery.trim().toLowerCase();
  const visibleProjects = page === 'projects' ? projects.filter(project =>
    project.name.toLowerCase().includes(query) || project.path.toLowerCase().includes(query)) : [];
  const selectedProject = visibleProjects.find(project => project.id === selectedProjectId) ?? visibleProjects[0];
  const contextRepo = job?.repo ?? selectedProject?.path;
  const openNewJob = useCallback(() => setDialog({ repo: contextRepo }), [contextRepo]);
  const hasData = Boolean(data);
  useEffect(() => {
    if (!hasData || dialog) return;
    const onKeyDown = event => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key?.toLowerCase() !== 'n') return;
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
      if (document.querySelector('dialog[open], [role="dialog"], [aria-modal="true"]')) return;
      event.preventDefault();
      openNewJob();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasData, dialog, openNewJob]);
  const currentSnapshot = connection === 'stale' ? null : snapshot;
  const liveJobs = activeMonitorJobs(currentSnapshot);
  const activeEntries = currentSnapshot?.activeJobs ?? data?.activeJobs ?? jobs.filter(isQueueActive);
  const activeById = new Map(activeEntries.map(entry => [activeJobId(entry), entry]).filter(([id]) => id));
  for (const entry of liveJobs) activeById.set(entry.id, entry);
  // Resolve status from the entry, then from /api/state; before state loads, an entry with no status and no approval counts as running.
  const entryRunning = (id, entry) => {
    if (entry?.status) return isRunningJob(entry);
    const known = jobsById.get(id);
    if (known) return isRunningJob(known);
    return !data && !entry?.approval;
  };
  const runningCount = [...activeById].filter(([id, entry]) => entryRunning(id, entry)).length;
  const waitingCount = data ? jobs.filter(item => item.status === 'waiting_approval').length :
    liveJobs.filter(item => item.approval).length;
  const queuedCount = data ? jobs.filter(isQueueWaiting).length : currentSnapshot?.queuedCount ?? 0;
  const reserve = data?.settings.reserve ?? {};
  const badges = { queue: waitingCount ? { value: waitingCount, tone: 'warn' } : runningCount ? { value: runningCount, tone: 'brand' } : null,
    projects: projects.length ? { value: projects.length, tone: '' } : null };
  return <AppLayout page={page} job={job} badges={badges} data={data} networkError={networkError}
    runningCount={runningCount} waitingCount={waitingCount} queuedCount={queuedCount}
    refresh={refresh} refreshing={refreshing} open={open} openNewJob={openNewJob} relayRestart={relayRestart}
    jobDialog={dialog ? <NewJob previous={dialog} jobs={jobs} projects={projects} settings={data.settings} quotas={data.quotas} close={() => setDialog(null)} created={created => {
      updateJob(created); setPage('queue'); setSelection(created.id); setDialog(null);
    }} /> : null}>
    <Suspense fallback={<PageLoading />}>
      {job ? <JobDetailView key={job.id} job={job} projectName={projectName} monitor={monitor} relayRestart={relayRestart}
        approvalRequested={detailTarget?.id === job.id && detailTarget.kind === 'approval'}
        reviewRequested={detailTarget?.id === job.id && detailTarget.kind === 'review'}
        fixRequested={detailTarget?.id === job.id && detailTarget.kind === 'fix'}
        onApproval={openApproval} onDestinationFocused={() => setDetailTarget(null)} back={() => open('queue')}
        retry={setDialog} updated={updateJob} removed={removeJob} onAcceptanceUpdated={onAcceptanceUpdated} roundLimit={data?.settings?.maxRounds} /> :
        page === 'settings' ? <>
          {data ? <SettingsPage initial={data.settings} quotas={data.quotas} staleWorktrees={data.staleWorktrees ?? 0}
            onCleanupDone={async () => { try { setData(await api('/state')); } catch {} }}
            onDirty={setSettingsDirty} changed={onSettingsUpdated} /> : null}</> :
        page === 'projects' ? (data ? <ProjectsPage projects={projects} jobs={jobs} createJob={openNewJob}
          searchQuery={searchQuery} setSearchQuery={setSearchQuery} visibleProjects={visibleProjects}
          selectedProject={selectedProject} setSelectedProjectId={setSelectedProjectId}
          added={addProject} removed={removeProject} select={select} updated={updateProject} /> : null) :
        page === 'quota' ? <QuotaPage data={data} reserve={reserve} /> :
        page === 'chat' ? <ChatPage api={api} jobs={data?.jobs} jobsError={networkError}
          initialDraft={chatDraft} onInitialDraftConsumed={consumeChatDraft}
          openJob={select} openJobFix={openFix} resumeJob={resumeJob} onJobCreated={updateJob} openAllJobs={() => { setFilter('all'); open('queue'); }} /> :
        page === 'stats' ? <StatsPage api={api} providers={providers} ProviderIcon={ProviderIcon} openJob={select} /> :
        <OverviewPage monitor={monitor} liveJobs={liveJobs} entryRunning={entryRunning} jobs={jobs}
          activeById={activeById} jobsById={jobsById} roundLimit={data?.settings?.maxRounds}
          quotas={data?.quotas} reserve={reserve} open={open} select={select} openApproval={openApproval}
          openReview={openReview} openChatDraft={openChatDraft} acknowledgeJob={acknowledgeJob}>
          <JobsPage jobs={jobs} activeById={activeById} providers={providers} ProviderIcon={ProviderIcon}
            projectOf={projectOf} formatJobTime={formatOverviewJobTime} stageOf={queueStage}
            filter={filter} setFilter={setFilter} select={select} create={openNewJob} canCreate={hasData}
            hasProjects={projects.length > 0} addProject={() => open('projects')} />
        </OverviewPage>}
    </Suspense>
  </AppLayout>;
}

createRoot(document.getElementById('root')).render(<App />);
