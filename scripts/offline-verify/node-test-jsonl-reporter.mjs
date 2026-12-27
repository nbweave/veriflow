// node:test reporter for verify.py: one JSON object per finished test or suite.
// Records names, files and outcomes only; failure text is capped.
export default async function* jsonlReporter(source) {
  for await (const event of source) {
    // Node's process wrapper alone can pass an empty file. Only a file-bearing
    // child summary proves that this file ran the node:test harness itself.
    if (event.type === 'test:summary' && event.data.file) {
      yield JSON.stringify({
        outcome: event.data.success ? 'pass' : 'fail',
        kind: 'file-summary', file: event.data.file, counts: event.data.counts,
        skip: false, todo: false,
      }) + '\n';
      continue;
    }
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { name, nesting, file, skip, todo, details } = event.data;
    const error = event.type === 'test:fail' ? details?.error : undefined;
    yield JSON.stringify({
      outcome: event.type === 'test:pass' ? 'pass' : 'fail',
      kind: details?.type ?? 'test',
      name,
      nesting,
      file: file ?? null,
      skip: skip === undefined || skip === false ? false : String(skip),
      todo: todo === undefined || todo === false ? false : String(todo),
      error: error === undefined ? null : String(error?.cause ?? error).slice(0, 2000),
    }) + '\n';
  }
}
