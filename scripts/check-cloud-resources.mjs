import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
const {
  CLOUDFLARE_API_TOKEN: token,
  CLOUDFLARE_ACCOUNT_ID: account,
  ASR_WORKER_NAME: scriptName,
  ASR_AUDIT_START: start,
  ASR_AUDIT_END: end,
} = process.env;
if (!token || !account || !scriptName || !start || !end)
  throw new Error(
    'Provide Cloudflare credentials, ASR_WORKER_NAME and ASR_AUDIT_START/END through the environment.',
  );
const query = async (query) => {
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Cloudflare analytics HTTP ${response.status}`);
  const result = await response.json();
  if (result.errors?.length)
    throw new Error('Cloudflare analytics query failed; check dataset access and time bounds.');
  return result.data;
};
const invocationFilter = { datetime_geq: start, datetime_leq: end, scriptName };
const fields = (object) =>
  Object.entries(object)
    .map(([key, value]) => `${key}:${JSON.stringify(value)}`)
    .join(',');
const invocation = await query(
  `{viewer{accounts(filter:{accountTag:${JSON.stringify(account)}}){durableObjectsInvocationsAdaptiveGroups(limit:5000,filter:{${fields(invocationFilter)}}){dimensions{namespaceId objectId} sum{requests}}}}}`,
);
const invocations = invocation.viewer.accounts[0]?.durableObjectsInvocationsAdaptiveGroups ?? [];
assert.ok(invocations.length < 5000, 'A nontruncated invocation scope is required.');
let namespaces = [...new Set(invocations.map((row) => row.dimensions.namespaceId))];
const objects = [...new Set(invocations.map((row) => row.dimensions.objectId))];
let scopeMethod = 'sampled DO invocations';
if (!namespaces.length) {
  // Low-volume new Workers can have no adaptive invocation samples while their
  // periodic memory samples exist. Resolve their actual namespace bindings.
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${encodeURIComponent(scriptName)}/settings`,
    { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20000) },
  );
  const settings = await response.json();
  if (!response.ok || !settings.success) throw new Error('Worker namespace lookup failed.');
  namespaces = [
    ...new Set(
      settings.result.bindings
        .filter((binding) => binding.type === 'durable_object_namespace' && binding.namespace_id)
        .map((binding) => binding.namespace_id),
    ),
  ];
  scopeMethod = 'Worker namespace bindings; all objects in those namespaces';
}
assert.ok(namespaces.length > 0, 'A verified namespace scope is required.');
const filter = {
  datetime_geq: start,
  datetime_leq: end,
  namespaceId_in: namespaces,
  ...(objects.length ? { objectId_in: objects } : {}),
};
const data = await query(
  `{schema:__type(name:"AccountDurableObjectsPeriodicGroupsMax"){fields{name description}} viewer{accounts(filter:{accountTag:${JSON.stringify(account)}}){durableObjectsPeriodicGroups(limit:5000,filter:{${fields(filter)}}){count dimensions{datetimeMinute} max{memoryUsageBytes activeWebsocketConnections} sum{exceededMemoryErrors exceededCpuErrors}}}}}`,
);
const rows = data.viewer.accounts[0]?.durableObjectsPeriodicGroups ?? [];
assert.ok(
  rows.length > 0 && rows.length < 5000,
  'Nontruncated periodic measurements are required.',
);
const description = data.schema.fields.find(
  (field) => field.name === 'memoryUsageBytes',
)?.description;
assert.match(description, /isolate memory usage.*bytes/);
const records = rows
  .map((row) => ({
    minute: row.dimensions.datetimeMinute,
    measurements: row.count,
    peakIsolateMemoryBytes: row.max.memoryUsageBytes,
    maxActiveWebSockets: row.max.activeWebsocketConnections,
    ...row.sum,
  }))
  .sort((a, b) => a.minute.localeCompare(b.minute));
const peak = Math.max(...records.map((row) => row.peakIsolateMemoryBytes));
assert.ok(Number.isFinite(peak) && peak > 0, 'Nonzero platform memory measurement is required.');
const report = {
  checkedUtc: new Date().toISOString(),
  source: 'Cloudflare GraphQL durableObjectsPeriodicGroups.max.memoryUsageBytes',
  metricDescription: description,
  scope: {
    start,
    end,
    method: scopeMethod,
    namespaceCount: namespaces.length,
    objectCount: objects.length || null,
  },
  peakIsolateMemoryBytes: peak,
  peakIsolateMemoryMiB: peak / 1048576,
  exceededMemoryErrors: records.reduce((n, r) => n + r.exceededMemoryErrors, 0),
  exceededCpuErrors: records.reduce((n, r) => n + r.exceededCpuErrors, 0),
  records,
  limitations: [
    'Observed periodic platform peak in the selected audit interval; unsampled transients are not measured.',
    'Scope follows DO namespaces/objects used by this Worker; periodic metrics do not expose script versions.',
    'Use a period in which the deployed source and runtime artifacts are known and unchanged.',
  ],
};
await mkdir('test/output', { recursive: true });
await writeFile('test/output/cloud-resource-results.json', JSON.stringify(report, null, 2) + '\n');
assert.equal(report.exceededMemoryErrors, 0);
assert.equal(report.exceededCpuErrors, 0);
// Successful requests alone do not certify the documented isolate envelope.
assert.ok(
  report.peakIsolateMemoryBytes <= 128 * 1024 * 1024,
  'Observed platform isolate peak exceeds 128 MiB.',
);
console.log(JSON.stringify(report));
