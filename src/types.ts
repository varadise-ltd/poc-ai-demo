// Domain types for the AI Cam POC Center.

export type Kpi = [label: string, value: string, change: string]

export interface ScriptParam {
  key: string
  label: string
  value: number | boolean
  min: number
  max: number
  step: number
  type: 'float' | 'number' | 'checkbox'
  description: string
}

export interface Script {
  id: string
  availableOrgs?: { org_id: string; org_name: string }[]
  allowedOrgIds?: string[]
  name: string
  meta: string
  loaded: boolean
  cameras: string[]
  kpis: Kpi[]
  description?: string
  params?: ScriptParam[]
  organization?: string
  /** Cosmos organization identifier used as the tenant key. */
  orgId?: string
  scenario?: string
  videoSource?: string
  rtmpOutput?: string
  /** Operator-created model (clones a built-in scenario's detector wiring). */
  custom?: boolean
  /** Soft-deleted model: hidden from the catalog, shown only in the restore list. */
  deleted?: boolean
  /** Counting script (People Counting / gate): supports count-line configuration. */
  isCounting?: boolean
  /** Static pedestrian/vehicle boundary: one line, with no IN/OUT direction. */
  isSegregation?: boolean
  /** ROI-based people/vehicle counting: draw ROI (no line), dedup in-ROI objects. */
  isRoiCounting?: boolean
  /** Face-recognition script: preview shows the recognized-person readout. */
  isFace?: boolean
  /** Port script (port / port_crane): preview shows the port live readout. */
  isPort?: boolean
  /** Pickup bay vehicle dwell script: preview shows stop-too-long readout. */
  isPickupBay?: boolean
  /** Detector type (e.g. port_terminal / port_crane) — distinguishes port sub-models. */
  detectorType?: string
}

export interface EventItem {
  time: string
  /** Epoch milliseconds; used to bucket events into fixed time windows. */
  timestamp?: number
  camera: string
  script: string
  name: string
  meta: string
  confidence: string
  ok: boolean
  /**
   * Durable event id; stable identity for prev/next navigation in Result detail.
   */
  eventId?: string
  /**
   * Detection snapshot stored by the backend (local path route or S3 URL).
   * Rendered in Result detail; empty when the event had no evidence picture.
   */
  imageUrl?: string
}

export interface HistoryEvent extends EventItem {
  date: string
}

export interface FaceEmbedding {
  id: number
  angle: string
  imageName: string
  image: string
  /** 后端生成并入库的缩略图 data URL（列表/角度预览直接展示）。 */
  thumbnail?: string
  hasEmbedding512?: boolean
}

export interface FaceData {
  id: number
  name: string
  imageName: string
  image: string
  /** 后端生成并入库的缩略图 data URL（圆形头像直接展示）。 */
  thumbnail?: string
  /** Cosmos organization identifier used as the tenant key. */
  orgId?: string
  hasEmbedding?: boolean
  hasEmbedding512?: boolean
  width?: number
  height?: number
  faceCount?: number
  /** Multi-angle embeddings (front / left / right / down …). */
  embeddings?: FaceEmbedding[]
  createdAt?: string
  updatedAt?: string
}

export interface FaceValidation {
  width: number
  height: number
  face_count: number
  detector: string
  warnings: string[]
  ok: boolean
}

export interface FaceMeta {
  active_dim: 128 | 512
  min_resolution: number
  available: Record<'128' | '512', boolean>
}

export type CameraStatus = 'online' | 'offline'

export interface Camera {
  id: string
  name: string
  rtmp: string
  status: CameraStatus
  resolution?: string
  rotate?: string
  organization?: string
  /** Cosmos organization identifier used as the tenant key. */
  orgId?: string
  orgName?: string
  /** Cosmos project identifier (project-scoped resources). */
  projectId?: string
  projectName?: string
  org_admin?: string
  /** Soft-deleted cameras are hidden from normal camera lists. */
  deleted?: boolean
  createdAt?: string
  updatedAt?: string
}

export interface ScriptRun {
  status: 'running' | 'stopped'
  camera?: string
  pid?: number | null
}

/** One AI model running (or not) on one camera — mirrors the backend CameraModelRun. */
export interface CameraModelRun {
  script_id: string
  camera: string
  status: 'running' | 'stopped'
  camera_status: CameraStatus
  /** False for a disabled instance, an offline camera, or one already running. */
  can_run: boolean
  mode: string
  health: string
  /** Why the camera cannot run / why the last start attempt failed (empty when fine). */
  message: string
  /** Instance switch owned by the Camera page; a disabled instance cannot run. */
  enabled: boolean
  /** Effective annotated output stream (set on the Camera page, shown on both). */
  output: string
  /** Display name of this camera's instance of the AI model. */
  name: string
}

export interface Alert {
  timestamp: string
  script: string
  message: string
  image_url?: string | null
  severity: string
  camera?: string | null
  confidence?: string | null
  // Optional envelope fields the backend projects from the durable `events`
  // table (see models/schemas.py: Alert). Kept optional for older backends.
  event_id?: string | null
  event_type?: string | null
  mode?: string
  received_time?: string | null
  /** AI model id behind `script` (a display name). */
  script_id?: string | null
}

// Per-camera AI model instance (index framework: cameraAI)
export interface CameraAI {
  iid: number
  camera: string
  scriptId: string
  name: string
  enabled: boolean
  output?: string
  params?: Record<string, number | boolean>
  /** Port multi-camera view role: '' (both/auto) | truck | crane. */
  viewRole?: string
}

export interface DashboardDefinition {
  id: string
  title: string
  subtitle: string
  models?: { id: string; name: string }[]
}

export interface DashboardRecord {
  record_id: string
  category: string
  event_time: string
  camera_id: string | null
  script_id: string
  person_name: string | null
  recognized: boolean | null
  status: string
  violation: string | null
  violations: string[]
  zone: string | null
  direction: string | null
  gate_id: string | null
  confidence: number | null
  message: string
  snapshot_url: string | null
  mode: string
}

export interface DashboardStat {
  label: string
  value: number
  tone: string
}

export interface DashboardQueryResult {
  dashboard_id: string
  total: number
  stats: DashboardStat[]
  records: DashboardRecord[]
  people?: string[]
  violations?: string[]
  offset?: number
  limit?: number
}
