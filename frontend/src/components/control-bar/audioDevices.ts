import type { DeviceItem } from '@/stores/configStore'

const USEFUL_SYSTEM_AUDIO_TERMS = [
  'blackhole',
  'soundflower',
  'loopback',
  'stereo mix',
  '立体声混音',
  'what u hear',
  'ishowu',
]

const NOISY_AUDIO_DEVICE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /zoomaudiodevice|zoom audio/i, reason: '会议软件虚拟设备' },
  { pattern: /microsoft teams audio|teams audio/i, reason: '会议软件虚拟设备' },
  { pattern: /webex|slack audio|discord/i, reason: '软件虚拟设备' },
  { pattern: /obs virtual|obs audio|obs-audio/i, reason: '录屏软件虚拟设备' },
  { pattern: /background music|eqmac|krisp|nvidia broadcast/i, reason: '音频增强/路由软件' },
  { pattern: /ndi audio|screenflow|sound siphon|audio hijack/i, reason: '音频路由软件' },
  { pattern: /aggregate device|multi-output device|multi output/i, reason: '聚合/多输出设备' },
  { pattern: /virtual/i, reason: '虚拟设备' },
]

function normalizeAudioDeviceName(name: string) {
  return name.toLowerCase().replace(/\s+/g, ' ').trim()
}

function getHiddenAudioDeviceReason(device: DeviceItem): string | null {
  const name = normalizeAudioDeviceName(device.name)
  if (device.is_loopback || USEFUL_SYSTEM_AUDIO_TERMS.some((term) => name.includes(term))) {
    return null
  }
  return NOISY_AUDIO_DEVICE_PATTERNS.find(({ pattern }) => pattern.test(device.name))?.reason ?? null
}

export function splitAudioDevices(devices: DeviceItem[]) {
  const visible: DeviceItem[] = []
  const hidden: Array<{ device: DeviceItem; reason: string }> = []
  for (const device of devices) {
    const reason = getHiddenAudioDeviceReason(device)
    if (reason) hidden.push({ device, reason })
    else visible.push(device)
  }
  return { visible, hidden }
}

export interface CandidateMicPreference {
  name: string
  host_api: string
}

export const CANDIDATE_MIC_PREFERENCE_STORAGE_KEY = 'ia_candidate_mic_preference'

export function readCandidateMicPreference(): CandidateMicPreference | null {
  try {
    const raw = localStorage.getItem(CANDIDATE_MIC_PREFERENCE_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const { name, host_api: hostApi } = parsed as Record<string, unknown>
    if (typeof name !== 'string' || typeof hostApi !== 'string') return null
    if (!name.trim() || !hostApi.trim()) return null
    return { name, host_api: hostApi }
  } catch {
    return null
  }
}

export function saveCandidateMicPreference(device: DeviceItem): void {
  try {
    localStorage.setItem(
      CANDIDATE_MIC_PREFERENCE_STORAGE_KEY,
      JSON.stringify({ name: device.name, host_api: device.host_api }),
    )
  } catch {
    // Preference persistence is best-effort when storage is unavailable.
  }
}

export function chooseCandidateMic(
  devices: DeviceItem[],
  selectedDeviceId: number | null,
  saved: CandidateMicPreference | null,
): DeviceItem | undefined {
  const candidates = devices.filter(
    (device) => !device.is_loopback && device.id !== selectedDeviceId,
  )
  if (saved) {
    const savedName = normalizeAudioDeviceName(saved.name)
    const exact = candidates.find(
      (device) =>
        normalizeAudioDeviceName(device.name) === savedName &&
        device.host_api === saved.host_api,
    )
    if (exact) return exact
    const byName = candidates.find(
      (device) => normalizeAudioDeviceName(device.name) === savedName,
    )
    if (byName) return byName
  }
  return candidates.find((device) => device.is_default_input) ?? candidates[0]
}
