import React from 'react';
import { LiveMonitor, ProviderIcon } from './AppLayout.jsx';
import { providers } from './appHelpers.js';
import { isRunningJob } from './overviewHelpers.js';
import { OverviewComposer, OverviewDecisions, OverviewQuotas } from './OverviewPanels.jsx';

export default function OverviewPage({
  monitor, liveJobs, entryRunning, jobs, activeById, jobsById, roundLimit, quotas, reserve,
  open, select, openApproval, openReview, openChatDraft, acknowledgeJob, children
}) {
  const liveOverviewJob = liveJobs.find(entry => entryRunning(entry.id, entry));
  const monitorFallback = liveOverviewJob ? null : jobs.find(item => isRunningJob(item) && activeById.has(item.id));
  return <div className="overview">
    {liveOverviewJob || monitorFallback ?
      <LiveMonitor monitor={monitor} job={liveOverviewJob} fallbackJob={monitorFallback}
        onDetails={select} onApproval={openApproval} onReview={openReview} showTeam pipelineOnly={!liveOverviewJob}
        stateJob={jobsById.get((liveOverviewJob ?? monitorFallback).id)} roundLimit={roundLimit} /> :
      <OverviewComposer jobs={jobs} onDraft={openChatDraft} />}
    <OverviewQuotas quotas={quotas} reserve={reserve} providers={providers} ProviderIcon={ProviderIcon}
      onMore={() => open('quota')} />
    <OverviewDecisions jobs={jobs} select={select} openApproval={openApproval} openReview={openReview}
      onAcknowledge={acknowledgeJob} />
    {children}
  </div>;
}
