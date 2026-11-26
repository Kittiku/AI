// Splits a job's history into main steps and system steps (worktree cleanup, Relay update, merge).
// Display only: events are never changed, and each keeps its original index.
export const systemStepTitles = new Set(['Git worktree', 'อัปเดต Relay', 'Merge', 'อนุมัติ merge', 'ปฏิเสธ merge']);

export function groupSystemSteps(events) {
  const main = [];
  const system = [];
  (Array.isArray(events) ? events : []).forEach((event, index) => {
    (systemStepTitles.has(event?.title) ? system : main).push({ event, index });
  });
  return { main, system };
}
