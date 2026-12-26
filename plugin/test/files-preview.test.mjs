import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { ProjectStore } from '../lib/store.js'
import { FileBlobs, ProjectFiles, mimeFor, previewMime } from '../lib/files.js'
import { Actions } from '../lib/actions.js'
import { registerRoutes, FILE_PATH } from '../lib/http.js'

let client
runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { client = definition.factory(() => ({})) } } },
})

test('uploaded file kinds are named by content, not only by a short legacy list', () => {
  assert.equal(mimeFor('data.csv'), 'text/csv')
  assert.equal(mimeFor('feed.xml'), 'text/xml')
  assert.equal(mimeFor('config.yaml'), 'text/yaml')
  assert.equal(mimeFor('notes.log'), 'text/plain')
  assert.equal(mimeFor('anim.gif'), 'image/gif')
  assert.equal(mimeFor('plan.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(mimeFor('sheet.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.equal(mimeFor('archive.unknownext'), 'application/octet-stream')
  assert.equal(mimeFor('Makefile'), 'application/octet-stream')
})

test('only images and readable text have an inline preview type', () => {
  assert.equal(previewMime({ path: 'a.png', mime: 'image/png' }), 'image/png')
  assert.equal(previewMime({ path: 'a.webp' }), 'image/webp')
  assert.equal(previewMime({ path: 'a.svg', mime: 'image/svg+xml' }), 'image/svg+xml')
  assert.equal(previewMime({ path: 'a.md', mime: 'text/markdown' }), 'text/markdown')
  assert.equal(previewMime({ path: 'a.csv' }), 'text/csv')
  assert.equal(previewMime({ path: 'a.json' }), 'application/json')
  assert.equal(previewMime({ path: 'a.bin', mime: 'application/octet-stream' }), null)
  assert.equal(previewMime({ path: 'a.pdf', mime: 'application/pdf' }), null)
  assert.equal(previewMime({ path: 'a.png', mime: 'application/octet-stream' }), 'image/png')
})

function fileRoute(files, store = { rev: 0, onChange: () => () => {} }) {
  const routes = new Map()
  const dispose = registerRoutes({ connection: { fetch: { register(route) { routes.set(route.path, route); return () => {} } } } }, { store, driver: {}, actions: {}, files })
  return { route: routes.get(FILE_PATH), dispose }
}

test('file downloads keep attachment framing while inline previews use the real MIME and keep sandbox headers', async t => {
  const bytes = Buffer.from('name,score\nAda,9\n'), png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255])
  const seen = []
  const files = { async read(projectId, input) {
    seen.push({ projectId, input })
    if (input.file_id === 'png') return { file: { path: 'uploads/2026-12-26/ab12cd34-pic.png', mime: 'image/png', revision: 2 }, bytes: png }
    if (input.file_id === 'csv') return { file: { path: 'uploads/2026-12-26/ab12cd34-data.csv', mime: 'text/csv', revision: 1 }, bytes }
    if (input.file_id === 'bin') return { file: { path: 'blob.bin', mime: 'application/octet-stream', revision: 1 }, bytes }
    throw new Error('共享文件不存在')
  } }
  const { route, dispose } = fileRoute(files); t.after(dispose)
  const call = async query => route.fetch(new Request('http://fixture' + FILE_PATH + '?' + new URLSearchParams(query)))

  const download = await call({ projectId: 'p1', fileId: 'png' })
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-type'), 'application/octet-stream')
  assert.match(download.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''ab12cd34-pic\.png$/)
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png)
  assert.deepEqual(seen.at(-1), { projectId: 'p1', input: { file_id: 'png' } })

  const image = await call({ projectId: 'p1', fileId: 'png', revision: '2', inline: '1' })
  assert.equal(image.status, 200)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.match(image.headers.get('content-disposition'), /^inline; filename\*=UTF-8''ab12cd34-pic\.png$/)
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(image.headers.get('content-security-policy'), "sandbox; default-src 'none'")
  assert.equal(image.headers.get('cache-control'), 'no-store')
  assert.equal(image.headers.get('content-length'), String(png.length))
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png)
  assert.deepEqual(seen.at(-1), { projectId: 'p1', input: { file_id: 'png', revision: 2 } }, 'a preview can ask for one stored version')

  const text = await call({ projectId: 'p1', fileId: 'csv', inline: '1' })
  assert.equal(text.headers.get('content-type'), 'text/csv; charset=utf-8')
  assert.match(text.headers.get('content-disposition'), /^inline; /)
  assert.equal(await text.text(), bytes.toString())

  const binary = await call({ projectId: 'p1', fileId: 'bin', inline: '1' })
  assert.equal(binary.headers.get('content-type'), 'application/octet-stream', 'a binary cannot be forced inline')
  assert.match(binary.headers.get('content-disposition'), /^attachment; /)

  const missing = await call({ projectId: 'p1', fileId: 'nope', inline: '1' })
  assert.equal(missing.status, 400)
  assert.deepEqual(await missing.json(), { error: '共享文件不存在' })
})

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'mira-preview-'));t.after(() => rm(root, { recursive: true, force: true }))
  const store = new ProjectStore(join(root, 'data'), { warn() {} });store.load()
  const driver = { deliver() {}, status: () => 'idle', childrenOf: () => [], memberModel: () => null }
  const blobs = new FileBlobs(join(root, 'blobs'));await blobs.initialize()
  const files = new ProjectFiles(store, driver, { blobs })
  const actions = new Actions(store, driver, { files })
  const { projectId } = actions.createProject({ name: '附件' })
  return { root, store, files, actions, projectId }
}

test('a native image and a normal file both become project files with their real bytes and types', async t => {
  const env = await setup(t)
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3])
  const csv = Buffer.from('name,score\nAda,9\n')
  const imageDisk = join(env.root, 'image-host.bin'), fileDisk = join(env.root, 'file-host.bin')
  await writeFile(imageDisk, png);await writeFile(fileDisk, csv)
  const parts = [{ type: 'text', text: '看下这些' },
    { type: 'image', attachment: { attachmentId: 'sha256:a', name: '../我的图.webp', mediaType: 'image/png', bytes: png.length } },
    { type: 'file', attachment: { attachmentId: 'sha256:b', name: 'data.csv', bytes: csv.length } }]
  const hostPath = part => part.type === 'image' ? imageDisk : fileDisk

  const attachments = await env.actions.importNativeFiles(env.projectId, parts, hostPath)
  assert.equal(attachments.length, 2)
  assert.match(attachments[0].path, /^uploads\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-我的图\.png$/)
  assert.match(attachments[1].path, /^uploads\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-data\.csv$/)
  const image = await env.files.read(env.projectId, { file_id: attachments[0].fileId })
  assert.equal(image.file.mime, 'image/png');assert.equal(image.file.size, png.length);assert.deepEqual(image.bytes, png)
  const csvFile = await env.files.read(env.projectId, { file_id: attachments[1].fileId })
  assert.equal(csvFile.file.mime, 'text/csv');assert.equal(csvFile.file.size, csv.length);assert.deepEqual(csvFile.bytes, csv)
  assert.deepEqual(await env.actions.importNativeFiles(env.projectId, parts, hostPath), attachments, 'uploading the same bytes again reuses the project files')

  const { messageId } = env.actions.mirrorNativeChat({ projectId: env.projectId, text: '看下这些', attachments })
  const mirrored = env.store.get(env.projectId).messages.get(messageId)
  assert.deepEqual(mirrored.attachments, attachments)
})

test('conversation attachment labels show the original file name, its kind, and its size', () => {
  const project = { files: [
    { id: 'f1', path: 'uploads/2026-12-26/ab12cd34-登录截图.png', size: 2048, mime: 'image/png' },
    { id: 'f2', path: 'deliverables/report.md', size: 1536, mime: 'text/markdown' },
  ] }
  const png = client.resolveProjectFile(project, { fileId: 'f1', path: 'uploads/2026-12-26/ab12cd34-登录截图.png', revision: 1 })
  assert.equal(png.id, 'f1')
  assert.equal(client.fileDisplayName(png), '登录截图.png')
  assert.equal(client.fileKind(png), 'PNG')
  assert.equal(client.sizeLabel(png.size), '2 KB')
  assert.equal(client.fileDisplayName({ path: 'deliverables/report.md' }), 'report.md')
  assert.equal(client.fileKind({ path: 'deliverables/report.md', mime: 'text/markdown' }), 'MD')
  assert.equal(client.fileKind({ path: 'uploads/2026-12-26/ab12cd34-data.csv' }), 'CSV')
  assert.equal(client.fileDisplayName({ path: 'uploads/2026-12-26/ab12cd34-计划.v2.md' }), '计划.v2.md')
  assert.equal(client.fileDisplayDir({ path: 'uploads/2026-12-26/ab12cd34-data.csv' }), 'uploads')
  assert.equal(client.fileDisplayDir({ path: 'deliverables/report.md' }), 'deliverables')
  assert.equal(client.resolveProjectFile(project, { fileId: 'gone', path: 'deliverables/report.md' }).id, 'f2', 'a stale id falls back to the stored path')
  assert.equal(client.resolveProjectFile(project, { fileId: 'gone', path: 'nope.bin' }), null)
})
