const organization = { org_id: 'Varadise', org_name: 'Varadise', visible: true, status: 'active' }
const project = { ...organization, project_id: 'default', project_name: 'Port preview' }
const cameras = ['Quay 01', 'Quay 02'].map((name, index) => ({
  ...project, id: `preview-${index}`, name, organization: organization.org_id,
  status: 'online', rtmp: `demo://quay/${index}`, resolution: '1280x720', rotate: 0,
}))
const cameraList = [...cameras, {
  ...cameras[0], id: 'preview-offline', name: 'Quay 03', status: 'offline', rtmp: 'demo://quay/unavailable',
}]

export function previewCameraCheck(name: string) {
  const camera = cameraList.find(item => item.name === name)
  if (!camera) return
  const probe = camera.status === 'online'
    ? { stream_ok: true, width: 1280, height: 720, message: 'Valid video stream' }
    : { stream_ok: false, message: 'Stream could not be opened' }
  return { name, camera_id: camera.id, status: camera.status, probe: { valid: true, reachable: true, ...probe } }
}
const scripts = [
  { id: 'port', name: 'Port Trunk-detection', detector_type: 'port_terminal' },
  { id: 'port_crane', name: 'Port Crane-detection', detector_type: 'port_crane' },
  { id: 'port_b', name: 'Truck - Lane B', detector_type: 'port_terminal', custom: true, base_script_id: 'port' },
].map(model => ({
  ...project, ...model, loaded: true, is_port: true, cameras: cameras.map(camera => camera.name),
  meta: 'Local preview', scenario: 'Port', available_orgs: [organization], run: { status: 'running' },
}))
const dashboards = ['truck', 'crane'].map(id => ({
  id, title: id === 'truck' ? 'Truck Monitoring' : 'Crane Monitoring',
  subtitle: id === 'truck' ? 'Port Trunk-detection' : 'Port Crane-detection',
  models: scripts.filter(model => (model.detector_type === 'port_crane') === (id === 'crane'))
    .map(({ id, name }) => ({ id, name })),
}))

const hour = 3600_000
const iso = (time: number) => new Date(time).toISOString()
const started = Date.now()

function report(path: string, params: URLSearchParams) {
  const model = scripts.find(item => item.id === params.get('script_id'))
  if (!model) return
  const crane = model.detector_type === 'port_crane'
  if (path.startsWith('/api/dashboard/') && path !== `/api/dashboard/${crane ? 'crane' : 'truck'}/query`) return
  const now = Date.now()
  const start = Date.parse(params.get('start') || '') || now - 24 * hour
  const end = Date.parse(params.get('end') || '') || now + 1
  const days = Math.max(1, Math.round((end - start) / (24 * hour)))
  const selected = [...params.getAll('camera_ids'), ...params.getAll('camera_id')]
  const sessions = []
  const records: { id: string; time: string; camera: string; kind: string; seconds: number | null; status: string }[] = []
  const modelId = model.id
  const kinds = crane ? ['LOAD', 'DISCHARGE', 'IDLE'] : ['IN_EMPTY', 'LOADED', 'OUT']
  for (const [index, camera] of cameras.entries()) {
    if (selected.length && !selected.some(value => [camera.id, camera.name, 'all'].includes(value))) continue
    function add(time: number, kind: string, seconds: number | null) {
      if (time < start || time >= end || time > now) return
      const status = kind === 'IDLE' ? 'Idle' : (seconds ?? 0) > (crane ? 360 : 840) ? 'Watch' : 'OK'
      records.push({ id: `${modelId}-${index}-${time}`, time: iso(time), camera: camera.name, kind, seconds, status })
    }
    for (let step = 0; step < 30 * 12; step++) {
      const finish = started - (step * 2 + index) * hour - 60_000
      if (finish < start) break
      if (finish >= end) continue
      const seconds = (crane ? 70 : model.id === 'port_b' ? 400 : 40) + (step * 83 + index * 47) % (crane ? 310 : 600)
      const begin = finish - seconds * 1000
      const kind = crane ? kinds[step % 3] : 'OUT'
      if (!crane) {
        add(begin, 'IN_EMPTY', null)
        add(finish - 20_000, 'LOADED', null)
      }
      add(finish, kind, seconds)
      if (kind !== 'OUT' && kind !== 'LOAD') continue
      sessions.push({ id: `${model.id}-${index}-${step}`, camera: camera.name, start: iso(begin), end: iso(finish), seconds })
    }
    if (!path.startsWith('/api/dashboard/')) {
      const latest = Math.floor((now - started) / 4000)
      for (let tick = Math.max(0, latest - 59); tick <= latest; tick++) {
        add(started + tick * 4000, kinds[tick % 3], crane ? 110 : tick % 3 === 2 ? 420 : null)
      }
    }
  }
  sessions.sort((left, right) => left.end.localeCompare(right.end))
  records.sort((left, right) => right.time.localeCompare(left.time))
  const completed = records.filter(row => row.kind === (crane ? 'LOAD' : 'OUT') && row.seconds !== null)
  const average_seconds = completed.length ? completed.reduce((sum, row) => sum + (row.seconds ?? 0), 0) / completed.length : null
  const trucks_per_day = crane ? null : sessions.length / days
  if (params.get('analytics') === 'true') return { days, sessions, entries: sessions.length, average_seconds, trucks_per_day }
  const offset = Number(params.get('offset')) || 0
  const rows = records.slice(offset, offset + (Number(params.get('limit')) || 20))
  if (path === '/api/alerts/count') return { total: records.length }
  if (path === '/api/alerts') return rows.map(row => ({
    timestamp: row.time, event_id: row.id, camera: row.camera, script_id: model.id, script: model.name,
    message: row.kind, severity: 'Info', mode: 'mock',
  }))
  return { total: records.length, average_seconds, trucks_per_day, records: rows }
}

export function previewData(path: string, params: URLSearchParams) {
  switch (path) {
    case '/auth/me': return { sub: 'preview', name: 'Local preview' }
    case '/api/orgs': return { organizations: [organization], default_org_id: organization.org_id, allowed_org_ids: [organization.org_id] }
    case '/api/orgs/sync-context': return { organization, project }
    case '/api/orgs/Varadise': return organization
    case '/api/projects': return [project]
    case '/api/projects/default': return project
    case '/api/scripts/management-permissions': return { can_manage_models: false }
    case '/api/scripts': return scripts
    case '/api/cameras': return cameraList.filter(camera => !params.get('status') || camera.status === params.get('status'))
    case '/api/camera-ai': return scripts.flatMap((model, index) => cameras.map((camera, position) => ({
      iid: index * cameras.length + position + 1, camera: camera.name, script_id: model.id, name: model.name, enabled: true,
    })))
    case '/api/faces': return []
    case '/api/faces/meta': return { enabled: false }
    case '/api/dashboard': return { ...organization, dashboards }
    case '/api/dashboard/truck/query':
    case '/api/dashboard/crane/query':
    case '/api/port/monitoring':
    case '/api/alerts':
    case '/api/alerts/count': return report(path, params)
    case '/api/port/crane/live': return { state: 'LOAD', running: true, mode: 'mock', containers: 1, spreaders: 1, hatches: 0 }
  }
  if (path.startsWith('/api/roi/')) return { camera: params.get('camera'), rois: [] }
  const route = path.match(/^\/api\/scripts\/([^/]+)\/(status|cameras)$/)
  if (!route) return
  const model = scripts.find(item => item.id === route[1])
  if (!model) return route[2] === 'cameras' ? [] : undefined
  if (route[2] === 'status') return { status: 'running', camera: params.get('camera') }
  return cameras.map(camera => ({
    script_id: model.id, name: model.name, camera: camera.name, camera_status: camera.status, enabled: true,
    status: 'running', can_run: false, mode: 'mock', health: 'healthy', message: '', output: '',
  }))
}

export function previewFrame(params: URLSearchParams) {
  const crane = params.get('script_id') === 'port_crane'
  const camera = cameras.find(item => item.name === params.get('camera')) ?? cameras[0]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" font-family="monospace" font-size="26">
    <rect width="1280" height="720" fill="#263943"/>
    <path d="M0 225H1280M0 540H1280" stroke="#93a6aa" stroke-width="6" stroke-dasharray="40 22"/>
    <text x="40" y="55" fill="white">${camera.name} / SIMULATION</text>
    <g><animateTransform attributeName="transform" type="translate" values="${crane ? '0 -120;0 80;0 -120' : '-340 0;320 0;-340 0'}" dur="12s" repeatCount="indefinite"/>
      <rect x="420" y="298" width="370" height="158" fill="#c86f39"/>
      <path d="M440 378H775" stroke="#99542f" stroke-width="140" stroke-dasharray="6 18"/>
      ${crane ? '<path d="M470 298V-100M740 298V-100" stroke="#ffd36b" stroke-width="9"/>' : '<rect x="800" y="300" width="100" height="154" rx="18" fill="#e8e8dd"/><rect x="850" y="315" width="30" height="124" fill="#587384"/>'}
      ${params.get('annotate') === 'true' ? `<rect x="405" y="283" width="${crane ? 400 : 510}" height="188" stroke="#8af9ba" stroke-width="4" fill="none"/><text x="405" y="270" fill="#8af9ba">${crane ? 'Container' : 'Truck'}</text>` : ''}
    </g></svg>`
}