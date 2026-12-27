// Real ReportsService and real temporary-file allocation. Prisma, Nest decorators,
// placement policy, read service and workbook serialization are explicit doubles.
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import loader from '../../../../tests/offline-hardening/support/load-typescript.cjs';
const root = process.env.VERIFLOW_BASELINE_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const NOW = 1789154400000;
class FixedDate extends Date { static now() { return NOW; } }
class NotFoundException extends Error {}
async function harness(t, options = {}) {
  const out = await fs.mkdtemp(join(tmpdir(), 'veriflow-report-synthetic-'));
  t.after(() => fs.rm(out, { recursive: true, force: true }));
  const calls = [], records = [], inputs = [];
  const project = { id: 'project-synthetic', number: 'SYN/001', placementPolicy: 'fixture-policy',
    targetUrl: 'https://target.example/', requiredLinks: 1, errors: [] };
  const guard = file => { assert.ok(resolve(file) === out || resolve(file).startsWith(out + sep), 'IO outside synthetic directory'); };
  const io = {
    mkdir: async (file, config) => { guard(file); calls.push(['mkdir']); return fs.mkdir(file, config); },
    open: async (file, flags) => { guard(file); calls.push(['open', file, flags]); if (options.openError) throw options.openError; return fs.open(file, flags); },
    unlink: async (file) => { guard(file); calls.push(['unlink', file]); if (options.unlinkError) throw options.unlinkError; return fs.unlink(file); },
  };
  const module = loader.loadTypescript(root, 'apps/api/src/reports/reports.service.ts', {
    globals: { Date: FixedDate, process: { env: {}, cwd: () => out } },
    mocks: {
      '@nestjs/common': { Injectable: () => value => value, NotFoundException },
      '@nestjs/config': { ConfigService: class {} }, '@prisma/client': { Prisma: {} },
      'node:fs/promises': io, 'node:path': { dirname, join, resolve, sep, relative: (await import('node:path')).relative },
      '../prisma/prisma.service': { PrismaService: class {} }, '../placements/placement-read.service': { PlacementReadService: class {} },
      '../sites/internal-sites': { isInternalHarnessSite: site => { calls.push(['harnessPolicy', site]); return site?.syntheticHarness === true; } },
      '../sites/site-public-evidence': { isExactPlacementAcceptedForPolicy: (policy, placement) => { calls.push(['acceptancePolicy', policy, placement.id]); return placement.syntheticAccepted === true; } },
      './report-workbook': { buildProjectReportWorkbook: input => {
        inputs.push(input); if (options.buildError) throw options.buildError;
        const ordinal = inputs.length, summary = { ordinal };
        return { summary, workbook: { xlsx: { writeFile: async file => {
          guard(file); calls.push(['writeFile', ordinal, file]);
          if (options.partialWriteError) {
            await fs.writeFile(file, 'SYNTHETIC_PARTIAL_BYTES');
            throw options.partialWriteError;
          }
          if (options.writeError) throw options.writeError;
          await fs.writeFile(file, `SYNTHETIC_WORKBOOK_${ordinal}`);
        } } } };
      } },
    },
  });
  const prisma = {
    project: { findUnique: async () => options.missingProject ? null : project },
    report: { create: async ({ data }) => { const record = { id: `report-${records.length + 1}`, ...data }; records.push(record); return record; },
      findUnique: async ({ where }) => records.find(r => r.id === where.id) ?? null,
      findMany: async args => args },
  };
  const reads = { list: async () => options.placements ?? [], canonicalFailures: async () => options.errors ?? [] };
  const service = new module.ReportsService(prisma, reads, { get: () => out });
  return { ...module, service, out, calls, records, inputs, project };
}
test('concurrent same-project/same-millisecond reports retain distinct files and matching DB summaries', async t => {
  const h = await harness(t);
  const records = await Promise.all(Array.from({ length: 8 }, (_, i) => h.service.createProjectReport(h.project.id, `operator-${i}`)));
  assert.equal(new Set(records.map(r => r.filePath)).size, records.length);
  for (const record of records) {
    assert.equal(await fs.readFile(record.filePath, 'utf8'), `SYNTHETIC_WORKBOOK_${record.summary.ordinal}`);
    assert.equal(record.format, 'xlsx'); assert.equal(record.projectId, h.project.id);
    assert.equal((await h.service.getDownload(record.id)).filePath, record.filePath);
  }
});
test('existing timestamp output is retained byte-for-byte, never overwritten by another report', async t => {
  const h = await harness(t), original = join(h.out, `project-SYN_001-${NOW}.xlsx`);
  await fs.writeFile(original, 'EXISTING_SYNTHETIC_REPORT');
  const report = await h.service.createProjectReport(h.project.id);
  assert.notEqual(report.filePath, original);
  assert.equal(await fs.readFile(original, 'utf8'), 'EXISTING_SYNTHETIC_REPORT');
  assert.equal(await fs.readFile(report.filePath, 'utf8'), 'SYNTHETIC_WORKBOOK_1');
});
test('collision-free naming remains unchanged, including sanitization and extension', async t => {
  const h = await harness(t), report = await h.service.createProjectReport(h.project.id, 'operator');
  assert.equal(report.filePath, join(h.out, `project-SYN_001-${NOW}.xlsx`));
  assert.equal(report.createdBy, 'operator');
});
test('allocation errors other than EEXIST propagate unchanged and do not create report rows', async t => {
  if (process.env.VERIFLOW_BASELINE_ROOT) return t.skip('new allocation error path; not a baseline regression');
  const error = Object.assign(new Error('synthetic filesystem failure'), { code: 'EIO' });
  const h = await harness(t, { openError: error });
  await assert.rejects(h.service.createProjectReport(h.project.id), e => e === error);
  assert.equal(h.records.length, 0); assert.equal(h.calls.filter(c => c[0] === 'open').length, 1);
  assert.equal(h.calls.filter(c => c[0] === 'writeFile').length, 0);
});
test('workbook construction failure does not reserve a file or create a report row', async t => {
  const error = new Error('synthetic builder failure'), h = await harness(t, { buildError: error });
  await assert.rejects(h.service.createProjectReport(h.project.id), e => e === error);
  assert.equal(h.records.length, 0); assert.deepEqual(await fs.readdir(h.out), []);
});
test('workbook write failure propagates without claiming a completed report and cleans up the reserved file', async t => {
  const error = new Error('synthetic write failure'), h = await harness(t, { writeError: error });
  await assert.rejects(h.service.createProjectReport(h.project.id), e => e === error);
  assert.equal(h.records.length, 0);
  assert.deepEqual(await fs.readdir(h.out), []);
  assert.equal(h.calls.filter(c => c[0] === 'unlink').length, 1);
});
test('workbook partial write failure cleans up the partial file and preserves write exception', async t => {
  const error = new Error('synthetic partial write failure'), h = await harness(t, { partialWriteError: error });
  await assert.rejects(h.service.createProjectReport(h.project.id), e => e === error);
  assert.equal(h.records.length, 0);
  assert.deepEqual(await fs.readdir(h.out), []);
  assert.equal(h.calls.filter(c => c[0] === 'unlink').length, 1);
});
test('cleanup failure during write failure does not replace original write exception', async t => {
  const writeError = new Error('synthetic write failure');
  const unlinkError = Object.assign(new Error('synthetic unlink failure'), { code: 'EACCES' });
  const h = await harness(t, { writeError, unlinkError });
  await assert.rejects(h.service.createProjectReport(h.project.id), e => e === writeError);
  assert.equal(h.records.length, 0);
  assert.equal(h.calls.filter(c => c[0] === 'unlink').length, 1);
});
test('workbook write failure cleans up only its own reservation and preserves pre-existing reports', async t => {
  const error = new Error('synthetic write failure'), h = await harness(t, { writeError: error });
  const existing = join(h.out, 'project-SYN_PRE-12345.xlsx');
  await fs.writeFile(existing, 'PRE_EXISTING_BYTES');
  await assert.rejects(h.service.createProjectReport(h.project.id), e => e === error);
  assert.equal(h.records.length, 0);
  assert.deepEqual(await fs.readdir(h.out), ['project-SYN_PRE-12345.xlsx']);
  assert.equal(await fs.readFile(existing, 'utf8'), 'PRE_EXISTING_BYTES');
});
test('missing project retains the existing exception and never touches the output directory', async t => {
  const h = await harness(t, { missingProject: true });
  await assert.rejects(h.service.createProjectReport(h.project.id), { message: 'Project not found' });
  assert.deepEqual(h.calls, []); assert.equal(h.records.length, 0);
});
test('placement-policy delegation, row ordering, target fallback and error ordering are preserved', async t => {
  const placements = [
    { id: 'harness', site: { syntheticHarness: true }, syntheticAccepted: true },
    { id: 'rejected', site: {}, syntheticAccepted: false },
    { id: 'accepted', site: {}, syntheticAccepted: true, anchor: '', targetLink: { url: 'https://selected.example/', anchor: 'fallback' } },
    { id: 'fallback', site: {}, syntheticAccepted: true, anchor: null, targetLink: null },
  ];
  const early = { id: 'early', site: null, createdAt: new Date(1) }, late = { id: 'late', site: null, createdAt: new Date(2) };
  const h = await harness(t, { placements, errors: [early] }); h.project.errors = [late];
  await h.service.createProjectReport(h.project.id);
  assert.deepEqual(h.calls.filter(c => c[0] === 'acceptancePolicy').map(c => c.slice(1)), [
    ['fixture-policy', 'rejected'], ['fixture-policy', 'accepted'], ['fixture-policy', 'fallback'],
  ]);
  const input = h.inputs[0]; assert.deepEqual(Array.from(input.placements, p => p.id), ['accepted', 'fallback']);
  assert.equal(input.placements[0].anchor, ''); assert.equal(input.placements[0].targetUrl, 'https://selected.example/');
  assert.equal(input.placements[1].targetUrl, h.project.targetUrl); assert.equal(input.placements[1].anchor, undefined);
  assert.deepEqual(Array.from(input.errors, e => e.id), ['early', 'late']); assert.deepEqual(h.project.errors, [late]);
});
test('download confinement and missing-report exception remain unchanged', async t => {
  const h = await harness(t);
  for (const candidate of [join(h.out, '../outside.xlsx'), join(h.out, '../../outside.xlsx')]) {
    assert.throws(() => h.assertReportPathInsideDir(candidate, h.out), { message: 'Report file not found' });
  }
  assert.equal(h.assertReportPathInsideDir(join(h.out, 'inside.xlsx'), h.out), join(h.out, 'inside.xlsx'));
  await assert.rejects(h.service.getDownload('absent'), { message: 'Report not found' });
});
