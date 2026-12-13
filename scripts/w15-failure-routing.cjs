// Apply only to the current published graph. Never replace production credentials
// or the legacy health webhook from a sanitized workflow export.
const monitorId = 'Hsl7GR5EebBNXkbp';
const parents = ['9E0oVs46bMoiyRIP', 'TDwc85g03FqPf9D6', 'HduzTWm0ekmrvwrn',
  'KhMxEgo57Deo1QWu', 'D4rQ0zJG8JlKhZqq', '8ZqgZ7ksY0Fj8Acx', 'd7wi1rS0CxGVdRVb'];
const trigger = 'Parent Workflow Error';
const names = [trigger, 'Report Verified Failure', 'Check Assembly Recovery', 'Wait for Assembly Lease', 'Reconcile Stopped Assembly'];

function configure(workflow) {
  if (parents.includes(workflow.id)) {
    if (workflow.settings.errorWorkflow && workflow.settings.errorWorkflow !== monitorId) throw Error('Unexpected error owner');
    workflow.settings.errorWorkflow = monitorId;
    workflow.settings.saveDataErrorExecution = 'all';
    return;
  }
  // W1.5 lives in the team project. Its credential is scoped to that project,
  // and same-owner callers exclude the seven production parent workflows.
  const credential = workflow.nodes.find(node => node.name === 'Orphaned: Recover: Create Manifest')?.credentials?.httpHeaderAuth;
  if (workflow.id !== monitorId || !credential?.id || workflow.settings.errorWorkflow) throw Error('Invalid W1.5 configuration');
  const existing = workflow.settings.callerIds;
  if (existing && existing !== parents.join(',')) throw Error('Unexpected caller list');
  workflow.settings.callerPolicy = 'workflowsFromAList';
  workflow.settings.callerIds = parents.join(',');
  const http = phase => ({
    type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, retryOnFail: true, maxTries: 5, waitBetweenTries: 5000,
    credentials: { httpHeaderAuth: credential },
    parameters: {
      method: 'POST', url: 'https://admin.littleherolabs.com/api/internal/workflow-jobs/report-failure',
      authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
      sendBody: true, specifyBody: 'json',
      jsonBody: `={{ { executionId: $('${trigger}').first().json.execution.id, phase: '${phase}' } }}`,
      options: { timeout: 60000, redirect: { redirect: { followRedirects: false } } },
    },
  });
  const nodes = [
    { type: 'n8n-nodes-base.errorTrigger', typeVersion: 1, parameters: {} },
    http('report'),
    { type: 'n8n-nodes-base.code', typeVersion: 2, parameters: {
      mode: 'runOnceForAllItems', language: 'javaScript',
      jsCode: "return $input.first().json.action === 'wait' ? $input.all() : [];",
    } },
    { type: 'n8n-nodes-base.wait', typeVersion: 1.1, parameters: { resume: 'timeInterval', amount: 6, unit: 'minutes' } },
    http('recover'),
  ];
  const ids = ['0fce6fb5-9bd0-4972-a6bb-67996f5a5be8','a982689b-e75b-40aa-8959-35034e5cbd87',
    '5e6b2f93-78f2-44eb-8ce5-df513ad6983d','4a804eb7-9d00-4c8d-aab6-2e630c85bd82','3ab49880-1cef-4c9c-956c-3f9ec14a856b'];
  if (workflow.nodes.some(node => (names.includes(node.name) || node.type.endsWith('.errorTrigger')) && !ids.includes(node.id))) {
    throw Error('Unexpected error branch');
  }
  workflow.nodes = workflow.nodes.filter(node => !ids.includes(node.id));
  nodes.forEach((node, index) => {
    workflow.nodes.push({ ...node, name: names[index], id: ids[index], position: [-1000 + index * 240, -1600] });
    if (index) workflow.connections[names[index - 1]] = { main: [[{ node: names[index], type: 'main', index: 0 }]] };
  });
}
module.exports = { configure, parents, monitorId };
