import { createWorkerActivityView, nativeWorkerActivity } from '/native-agents.js';
const $ = id => document.getElementById(id);
document.title = 'TEST FIXTURE — no live agents';
$('threadTitle').textContent = 'TEST FIXTURE — no live agents';
$('statusLine').textContent = 'Renderer/layout only · no provider calls';
$('workspaceHeader').textContent = 'fixture';
$('emptyState').classList.add('hidden');
$('timeline').classList.remove('hidden');
$('timeline').replaceChildren();
$('threadList').textContent = 'Fixture Main remains selected';
const labels = { workerNativeSource: 'Official native (fixture)', workerTask: 'Native agent activity', workerOutput: 'Output', workerCancel: 'Stop fixture', workerDismiss: 'Dismiss fixture', workerOpenThread: 'Refresh fixture' };
let ticks = 0, stopped = 0;
const view = createWorkerActivityView({ document, panel: $('workerDetailPanel'), body: $('workerDetailBody'), meta: $('workerDetailMeta'),
  label: key => labels[key] || key, canStop: () => true, onStop: async () => { stopped++; counter.textContent = `Stops: ${stopped}`; },
  onDismiss: task => rows.get(task.taskId)?.node.remove() });
$('closeWorkerDetail').onclick = () => view.close();
const counter = document.createElement('p'); counter.id = 'fixtureCounter'; counter.textContent = 'Updates: 0 · Stops: 0';
const update = document.createElement('button'); update.id = 'fixtureUpdate'; update.textContent = 'Start fixture updates';
$('timeline').append(counter, update);
const longOutput = Array.from({ length: 700 }, (_, i) => `Fixture output ${i}: ` + 'wide_token_'.repeat(15)).join('\n');
const tasks = [
  nativeWorkerActivity({ id: 'native-completed', type: 'collabAgentToolCall', tool: 'spawnAgent', model: 'fixture-model', receiverThreadIds: ['fixture-completed-child'], agentsStates: { 'fixture-completed-child': { status: 'completed', message: longOutput } } }, 'fixture-main'),
  nativeWorkerActivity({ id: 'native-running', type: 'collabAgentToolCall', tool: 'spawnAgent', model: 'fixture-model', receiverThreadIds: ['fixture-running-child'], agentsStates: { 'fixture-running-child': { status: 'running', message: longOutput } } }, 'fixture-main'),
];
const rows = new Map(tasks.map(task => { const row = view.activity(task); $('timeline').append(row.node); return [task.taskId, row]; }));
let timer;
update.onclick = () => {
  if (timer) { clearInterval(timer); timer = null; update.textContent = 'Start fixture updates'; return; }
  update.textContent = 'Pause fixture updates';
  timer = setInterval(() => {
    ticks++; counter.textContent = `Updates: ${ticks} · Stops: ${stopped}`;
    for (const task of tasks) rows.get(task.taskId).update({ ...task, phase: `Fixture update ${ticks}`, latestAction: { text: 'Synthetic progress; no live agent is running.' } });
  }, 250);
};
for (const id of ['modelSelect', 'effortSelect']) $(id).append(new Option('Fixture only', 'fixture'));
const syncFixtureModelLabel=()=>{const label=$('selectedModelLabel');if(label)label.textContent=$('modelSelect').selectedOptions[0]?.textContent||''};
$('modelSelect').addEventListener('change',syncFixtureModelLabel);syncFixtureModelLabel();
for (const id of ['planModeToggle', 'contextUsage']) { $(id).classList.remove('hidden'); $(id).setAttribute('aria-hidden', 'false'); }
$('prompt').oninput = () => { $('prompt').style.height = 'auto'; $('prompt').style.height = Math.min($('prompt').scrollHeight, 190) + 'px'; };
$('send').onclick = () => { counter.textContent = 'Fixture does not send model requests'; };
// Repeatable real-browser layout gate; run at each acceptance viewport via CUA.
const layoutReport = document.createElement('p'); layoutReport.id = 'fixtureLayoutReport';
function checkLayout() {
  const failures = [], panel = $('workerDetailPanel'), rect = panel.getBoundingClientRect();
  const open = !panel.classList.contains('hidden'), mobile = innerWidth <= 760;
  if (document.documentElement.scrollWidth > innerWidth + 1) failures.push('page horizontal overflow');
  if (open && (rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1)) failures.push('panel outside viewport');
  if (!open || !mobile) for (const id of ['attachButton', 'planModeToggle', 'modelSelect', 'effortSelect', 'contextUsage', 'autoScrollToggle', 'send']) {
    const r = $(id).getBoundingClientRect();
    if (r.left < 0 || r.right > (open ? rect.left : innerWidth) + 1 || r.bottom > innerHeight + 1) failures.push(`${id} clipped/occluded`);
  }
  layoutReport.textContent = `${failures.length ? 'FAIL: ' + failures.join(', ') : 'PASS: no overflow or control occlusion'} · ${innerWidth}×${innerHeight}`;
  return layoutReport.textContent;
}
for (const host of [$('timeline'), $('workerDetailBody')]) {
  const button = document.createElement('button'); button.textContent = 'Check fixture layout';
  button.onclick = () => { checkLayout(); host.append(layoutReport); }; host.append(button);
}

$('homeButton').onclick = () => { $('timeline').classList.add('hidden'); $('emptyState').classList.remove('hidden'); };
$('collapseSidebar').onclick = () => $('app').classList.add('sidebar-collapsed');
$('expandSidebar').onclick = () => $('app').classList.remove('sidebar-collapsed');
$('menuToggle').onclick = () => { $('sidebar').classList.add('open'); $('sidebarScrim').classList.remove('hidden'); };
$('sidebarScrim').onclick = () => { $('sidebar').classList.remove('open'); $('sidebarScrim').classList.add('hidden'); };
