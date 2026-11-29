<script setup lang="ts">
import { WEEKDAY_NAMES, buildIcs, formatMinutes, parseTimetable, type TimetableEvent, type Weekday } from '~/utils/ics'

const { locale } = useI18n()

const SAMPLE = [
  '时间\t星期一\t星期二\t星期三\t星期四\t星期五\t星期六\t星期日',
  '08:00-09:40\t高等数学\t\t\t大学英语\t\t\t',
  '10:35-11:20\t\t\t\t\t线性代数\t\t',
  '14:00-15:40\t\t\t\t\t\t\t体育',
  '16:00-17:30\t\t\t\t\t\t\t'
].join('\n')

function mondayOfThisWeek(): string {
  const date = new Date()
  const offset = (date.getDay() + 6) % 7
  date.setDate(date.getDate() - offset)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const raw = ref('')
const importedName = ref('')
const startDate = ref('')
const weeks = ref(16)
const calendarName = ref(locale.value === 'zh' ? '课程表' : 'Timetable')
const reminder = ref(10)
const fileError = ref('')

const reminderOptions = [
  { label: 'No reminder', value: -1 },
  { label: 'At start time', value: 0 },
  { label: '5 minutes before', value: 5 },
  { label: '10 minutes before', value: 10 },
  { label: '15 minutes before', value: 15 },
  { label: '30 minutes before', value: 30 },
  { label: '1 hour before', value: 60 },
  { label: '2 hours before', value: 120 },
  { label: '1 day before', value: 1440 }
]

onMounted(() => {
  startDate.value = mondayOfThisWeek()
})

const parsed = computed(() => (raw.value.trim() ? parseTimetable(raw.value) : null))

const built = computed(() => {
  const value = parsed.value
  if (!value?.ok) return null
  return buildIcs(value.events, {
    startDate: startDate.value,
    weeks: weeks.value,
    calendarName: calendarName.value,
    reminderMinutes: reminder.value
  })
})

const errorText = computed(() => {
  if (fileError.value) return fileError.value
  if (parsed.value && !parsed.value.ok) return parsed.value.error
  if (built.value && !built.value.ok) return built.value.error
  return ''
})

const warnings = computed(() => {
  const list: string[] = []
  if (parsed.value?.ok) list.push(...parsed.value.warnings)
  if (built.value?.ok) list.push(...built.value.warnings)
  return list
})

const ready = computed(() => Boolean(parsed.value?.ok && built.value?.ok))

interface PreviewGroup {
  day: Weekday
  label: string
  events: TimetableEvent[]
}

const preview = computed<{ groups: PreviewGroup[]; truncated: boolean }>(() => {
  const value = parsed.value
  if (!value?.ok) return { groups: [], truncated: false }
  const limit = 60
  let remaining = limit
  const groups: PreviewGroup[] = []
  for (const day of value.days) {
    const events = value.events.filter(event => event.weekday === day)
    const visible = events.slice(0, Math.max(0, remaining))
    remaining -= visible.length
    if (visible.length) groups.push({ day, label: WEEKDAY_NAMES[day], events: visible })
    if (remaining <= 0) break
  }
  return { groups, truncated: value.events.length > limit }
})

async function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  fileError.value = ''
  if (file.size > 5 * 1024 * 1024) {
    fileError.value = 'This file is larger than 5 MB. A timetable should be much smaller.'
    return
  }
  try {
    raw.value = await file.text()
    importedName.value = file.name
  } catch (error) {
    fileError.value = error instanceof Error ? error.message : 'Cannot read this file.'
  }
}

function loadExample() {
  raw.value = SAMPLE
  importedName.value = 'example.tsv'
  fileError.value = ''
}

function clearAll() {
  raw.value = ''
  importedName.value = ''
  fileError.value = ''
}

function download() {
  const value = built.value
  if (!value?.ok) return
  const safeName = (calendarName.value.trim() || 'timetable').replace(/[\\/:*?"<>|]/g, '_')
  downloadBlob(new Blob([value.ics], { type: 'text/calendar;charset=utf-8' }), `${safeName}.ics`)
}
</script>

<template>
  <div class="tool-ui">
    <p class="tool-hint">
      Paste a table copied from Excel, or import a CSV / TSV file. The first row must contain weekday
      headers; the first column must contain ranges such as 10:35-11:20.
    </p>

    <input
      type="file"
      accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain"
      @change="onFile"
    />

    <div class="tool-actions">
      <TButton size="small" severity="secondary" label="Load example" @click="loadExample" />
      <TButton size="small" severity="secondary" label="Clear" :disabled="!raw" @click="clearAll" />
      <span v-if="importedName" class="tool-hint">{{ importedName }}</span>
    </div>

    <textarea
      v-model="raw"
      class="tool-textarea ics-input"
      spellcheck="false"
      placeholder="Paste the timetable here…"
    />

    <p v-if="errorText" class="tool-hint ics-error">{{ errorText }}</p>
    <p v-for="warning in warnings" :key="warning" class="tool-hint ics-warning">{{ warning }}</p>

    <div v-if="parsed?.ok" class="tool-stat-grid">
      <div class="tool-stat"><b>{{ parsed.days.length }}</b><span>Days</span></div>
      <div class="tool-stat"><b>{{ parsed.events.length }}</b><span>Items / week</span></div>
      <div class="tool-stat"><b>{{ weeks }}</b><span>Weeks</span></div>
      <div class="tool-stat"><b>{{ parsed.events.length * weeks }}</b><span>Total events</span></div>
    </div>

    <div class="ics-settings">
      <div class="ics-field">
        <span class="tool-label">Week 1 Monday</span>
        <input v-model="startDate" type="date" />
      </div>
      <div class="ics-field">
        <span class="tool-label">Weeks</span>
        <InputNumber v-model="weeks" :min="1" :max="52" :step="1" :max-fraction-digits="0" size="small" />
      </div>
      <div class="ics-field">
        <span class="tool-label">Calendar name</span>
        <InputText v-model="calendarName" size="small" placeholder="Timetable" />
      </div>
      <div class="ics-field">
        <span class="tool-label">Reminder</span>
        <Select
          v-model="reminder"
          :options="reminderOptions"
          option-label="label"
          option-value="value"
          size="small"
        />
      </div>
    </div>

    <p v-if="built?.ok" class="tool-hint">
      {{ built.startMonday }} → {{ built.endDate }}
    </p>

    <div class="tool-actions">
      <TButton label="Download ICS" icon="pi pi-calendar-plus" :disabled="!ready" @click="download" />
    </div>

    <div v-if="preview.groups.length" class="ics-preview">
      <div v-for="group in preview.groups" :key="group.day" class="ics-day">
        <p class="tool-label ics-day-title">{{ group.label }}</p>
        <div v-for="(event, index) in group.events" :key="`${group.day}-${event.startMinutes}-${index}`" class="ics-event">
          <span class="ics-time">{{ formatMinutes(event.startMinutes) }}–{{ formatMinutes(event.endMinutes) }}</span>
          <span class="ics-title">{{ event.title }}</span>
        </div>
      </div>
    </div>
    <p v-if="preview.truncated" class="tool-hint">Showing the first 60 items only.</p>

    <div class="ics-hints">
      <p class="tool-hint">Empty cells are skipped. Multiple lines inside one cell become separate items.</p>
      <p class="tool-hint">Times are written as floating local time, so 10:35 stays 10:35 on any device. Repeating events use a weekly rule.</p>
      <p class="tool-hint">Reminders are written into the ICS as VALARM entries; the calendar app that imports the file delivers them.</p>
      <p class="tool-hint">The start date is aligned to the Monday of its week. Change the number of weeks to match the term.</p>
    </div>
  </div>
</template>

<style scoped>
.ics-input {
  min-height: 168px;
  resize: vertical;
}

.ics-error {
  color: #ef4444;
}

.ics-warning {
  color: #d97706;
}

.ics-settings {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 0.8rem;
}

.ics-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0.35rem;
}

.ics-field :deep(.p-inputtext),
.ics-field :deep(.p-inputnumber),
.ics-field :deep(.p-select) {
  width: 100%;
}

.ics-preview {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0.9rem;
  max-height: 340px;
  overflow: auto;
  padding: 0.9rem 1rem;
  border: 1px solid color-mix(in srgb, var(--p-text-color) 12%, transparent);
  border-radius: 10px;
  background: color-mix(in srgb, var(--p-text-color) 3%, transparent);
}

.ics-day {
  min-width: 0;
}

.ics-day-title {
  margin: 0 0 0.4rem;
}

.ics-event {
  display: flex;
  gap: 0.55rem;
  padding: 0.22rem 0;
  font-size: 0.79rem;
  line-height: 1.4;
}

.ics-time {
  flex: none;
  font-family: var(--font-code, ui-monospace, monospace);
  font-variant-numeric: tabular-nums;
  color: var(--p-text-muted-color);
}

.ics-title {
  min-width: 0;
  color: var(--p-text-color);
  overflow-wrap: anywhere;
}

.ics-hints {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding-top: 0.4rem;
  border-top: 1px solid color-mix(in srgb, var(--p-text-color) 10%, transparent);
}
</style>
