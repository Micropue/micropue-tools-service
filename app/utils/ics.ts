export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7

export interface TimetableEvent {
  weekday: Weekday
  startMinutes: number
  endMinutes: number
  title: string
}

export interface ParsedTimetable {
  events: TimetableEvent[]
  days: Weekday[]
  warnings: string[]
}

export type ParseTimetableResult = (ParsedTimetable & { ok: true }) | { ok: false; error: string }

export interface BuildIcsOptions {
  /** ISO date (YYYY-MM-DD). Any day in the first week is accepted; it is aligned to Monday. */
  startDate: string
  weeks: number
  calendarName: string
  /** Minutes before the start. 0 means at start time; omit or -1 for no alarm. */
  reminderMinutes?: number | null
}

export interface BuiltIcs {
  ics: string
  startMonday: string
  endDate: string
  eventCount: number
  occurrenceCount: number
  warnings: string[]
}

export type BuildIcsResult = (BuiltIcs & { ok: true }) | { ok: false; error: string }

const MAX_EVENTS = 5000

export const WEEKDAY_NAMES: Record<Weekday, string> = {
  1: 'Monday',
  2: 'Tuesday',
  3: 'Wednesday',
  4: 'Thursday',
  5: 'Friday',
  6: 'Saturday',
  7: 'Sunday'
}

const WEEKDAY_CODES: Record<Weekday, string> = {
  1: 'MO',
  2: 'TU',
  3: 'WE',
  4: 'TH',
  5: 'FR',
  6: 'SA',
  7: 'SU'
}

const WEEKDAY_ALIASES = ([
  ['星期一', 1],
  ['周一', 1],
  ['周1', 1],
  ['礼拜一', 1],
  ['週一', 1],
  ['月曜日', 1],
  ['月曜', 1],
  ['monday', 1],
  ['mon', 1],
  ['понедельник', 1],
  ['пн', 1],
  ['星期二', 2],
  ['周二', 2],
  ['周2', 2],
  ['礼拜二', 2],
  ['週二', 2],
  ['火曜日', 2],
  ['火曜', 2],
  ['tuesday', 2],
  ['tues', 2],
  ['tue', 2],
  ['вторник', 2],
  ['вт', 2],
  ['星期三', 3],
  ['周三', 3],
  ['周3', 3],
  ['礼拜三', 3],
  ['週三', 3],
  ['水曜日', 3],
  ['水曜', 3],
  ['wednesday', 3],
  ['weds', 3],
  ['wed', 3],
  ['среда', 3],
  ['ср', 3],
  ['星期四', 4],
  ['周四', 4],
  ['周4', 4],
  ['礼拜四', 4],
  ['週四', 4],
  ['木曜日', 4],
  ['木曜', 4],
  ['thursday', 4],
  ['thurs', 4],
  ['thur', 4],
  ['thu', 4],
  ['четверг', 4],
  ['чт', 4],
  ['星期五', 5],
  ['周五', 5],
  ['周5', 5],
  ['礼拜五', 5],
  ['週五', 5],
  ['金曜日', 5],
  ['金曜', 5],
  ['friday', 5],
  ['fri', 5],
  ['пятница', 5],
  ['пт', 5],
  ['星期六', 6],
  ['周六', 6],
  ['周6', 6],
  ['礼拜六', 6],
  ['週六', 6],
  ['土曜日', 6],
  ['土曜', 6],
  ['saturday', 6],
  ['sat', 6],
  ['суббота', 6],
  ['сб', 6],
  ['星期日', 7],
  ['星期天', 7],
  ['周日', 7],
  ['周天', 7],
  ['周7', 7],
  ['礼拜日', 7],
  ['礼拜天', 7],
  ['週日', 7],
  ['日曜日', 7],
  ['日曜', 7],
  ['sunday', 7],
  ['sun', 7],
  ['воскресенье', 7],
  ['вс', 7]
] as Array<[string, Weekday]>).sort((a, b) => b[0].length - a[0].length)

const TIME_RANGE_PATTERN =
  /^(\d{1,2})\s*[:：]\s*(\d{2})\s*(?:-|–|—|−|－|~|～|至|to)\s*(\d{1,2})\s*[:：]\s*(\d{2})$/i

function normalizeHeader(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\u3000]/g, '')
    .replace(/[.。、,:：()（）[\]【】"'“”‘’]/g, '')
}

function weekdayFromHeader(value: string): Weekday | null {
  const normalized = normalizeHeader(value)
  if (!normalized) return null
  const matches = new Set<Weekday>()
  for (const [alias, weekday] of WEEKDAY_ALIASES) {
    if (normalized.includes(alias)) matches.add(weekday)
  }
  return matches.size === 1 ? Array.from(matches)[0]! : null
}

function detectDelimiter(headerLine: string): string | null {
  const counts: Record<string, number> = { '\t': 0, ',': 0, ';': 0 }
  let quoted = false
  for (const character of headerLine) {
    if (character === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && character in counts) counts[character] = (counts[character] ?? 0) + 1
  }
  const candidates = ([
    ['\t', counts['\t'] ?? 0],
    [',', counts[','] ?? 0],
    [';', counts[';'] ?? 0]
  ] as Array<[string, number]>).sort((a, b) => b[1] - a[1])
  return candidates[0]![1] > 0 ? candidates[0]![0] : null
}

function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false

  for (let index = 0; index < text.length; index++) {
    const character = text[index]!

    if (quoted) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          cell += '"'
          index++
        } else {
          quoted = false
        }
      } else {
        cell += character
      }
      continue
    }

    if (character === '"' && cell === '') {
      quoted = true
    } else if (character === delimiter) {
      row.push(cell)
      cell = ''
    } else if (character === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (character !== '\r') {
      cell += character
    }
  }

  row.push(cell)
  if (row.some(value => value.trim() !== '')) rows.push(row)
  return rows
}

function parseTimeRange(value: string): { start: number; end: number } | null {
  const match = TIME_RANGE_PATTERN.exec(value.trim())
  if (!match) return null
  const startHour = Number(match[1])
  const startMinute = Number(match[2])
  const endHour = Number(match[3])
  const endMinute = Number(match[4])
  if (startHour > 23 || endHour > 23 || startMinute > 59 || endMinute > 59) return null
  const start = startHour * 60 + startMinute
  const end = endHour * 60 + endMinute
  return start < end ? { start, end } : null
}

function cleanTitle(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .trim()
}

export function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`
}

export function parseTimetable(input: string): ParseTimetableResult {
  const text = input
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[^\S\n]*\n)+/, '')
  if (!text.trim()) return { ok: false, error: 'Paste or import a timetable first.' }

  const headerLine = text.split('\n')[0] ?? ''
  const delimiter = detectDelimiter(headerLine)
  if (!delimiter) {
    return {
      ok: false,
      error: 'Could not detect a table separator. Use tabs (Excel copy) or comma-separated CSV.'
    }
  }

  const rows = parseDelimited(text, delimiter)
  if (!rows.length) return { ok: false, error: 'No readable table rows were found.' }

  const header = rows[0]!
  if (header.length < 2) {
    return { ok: false, error: 'The header needs a time column and at least one weekday column.' }
  }

  const warnings: string[] = []
  const columnDays = new Map<number, Weekday>()
  const seenDays = new Set<Weekday>()
  const dataRows = rows.slice(1)

  for (let column = 1; column < header.length; column++) {
    const label = header[column]?.trim() ?? ''
    const weekday = weekdayFromHeader(label)
    const hasData = dataRows.some(row => (row[column] ?? '').trim() !== '')

    if (!weekday) {
      if (hasData) {
        return {
          ok: false,
          error: `Column ${column + 1} is not a recognised weekday: ${label || '(empty)'}. Use 星期一–星期日 or Monday–Sunday.`
        }
      }
      continue
    }
    if (seenDays.has(weekday)) {
      return { ok: false, error: `Duplicate weekday column: ${WEEKDAY_NAMES[weekday]}.` }
    }
    seenDays.add(weekday)
    columnDays.set(column, weekday)
  }

  if (!columnDays.size) {
    return { ok: false, error: 'No weekday columns were found in the header.' }
  }

  const events: TimetableEvent[] = []
  const unique = new Set<string>()
  let duplicates = 0

  for (let index = 0; index < dataRows.length; index++) {
    const row = dataRows[index]!
    const rowNumber = index + 2
    if (!row.some(cell => cell.trim() !== '')) continue

    if (row.length > header.length && row.slice(header.length).some(cell => cell.trim() !== '')) {
      return { ok: false, error: `Row ${rowNumber} contains more columns than the header.` }
    }

    const timeCell = row[0]?.trim() ?? ''
    if (!timeCell) {
      return { ok: false, error: `Row ${rowNumber} has no time range. Expected something like 10:35-11:20.` }
    }

    const range = parseTimeRange(timeCell)
    if (!range) {
      return {
        ok: false,
        error: `Row ${rowNumber} has an invalid time range: "${timeCell}". Use a range like 10:35-11:20 with the end after the start.`
      }
    }

    for (const [column, weekday] of columnDays) {
      const cell = row[column] ?? ''
      const titles = cell
        .split('\n')
        .map(line => cleanTitle(line))
        .filter(Boolean)

      for (const title of titles) {
        const key = `${weekday}|${range.start}|${range.end}|${title}`
        if (unique.has(key)) {
          duplicates++
          continue
        }
        unique.add(key)
        events.push({
          weekday,
          startMinutes: range.start,
          endMinutes: range.end,
          title
        })
      }
    }

    if (events.length > MAX_EVENTS) {
      return { ok: false, error: `More than ${MAX_EVENTS} items were found. Split the table and try again.` }
    }
  }

  if (!events.length) return { ok: false, error: 'No events were found in the table.' }

  if (duplicates > 0) warnings.push(`Merged ${duplicates} duplicate item(s).`)

  const days = Array.from(seenDays).sort((a, b) => a - b)
  const missing = ([1, 2, 3, 4, 5, 6, 7] as Weekday[]).filter(day => !seenDays.has(day))
  if (missing.length) {
    warnings.push(`No columns for ${missing.map(day => WEEKDAY_NAMES[day]).join(', ')}; those days will not produce events.`)
  }

  events.sort(
    (a, b) =>
      a.weekday - b.weekday ||
      a.startMinutes - b.startMinutes ||
      a.endMinutes - b.endMinutes ||
      a.title.localeCompare(b.title)
  )

  return { ok: true, events, days, warnings }
}

function parseIsoDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(year, month - 1, day)
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null
  }
  return date
}

function formatIsoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function dateStamp(date: Date): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
}

function timeStamp(date: Date, minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const mins = minutes % 60
  return `${dateStamp(date)}T${pad2(hours)}${pad2(mins)}00`
}

function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n')
}

function foldLine(line: string): string[] {
  const encoder = new TextEncoder()
  const output: string[] = []
  let current = ''
  let bytes = 0

  for (const character of line) {
    const size = encoder.encode(character).length
    if (bytes + size > 75) {
      output.push(current)
      current = ` ${character}`
      bytes = 1 + size
    } else {
      current += character
      bytes += size
    }
  }
  output.push(current)
  return output
}

export function buildIcs(
  events: TimetableEvent[],
  options: BuildIcsOptions
): BuildIcsResult {
  if (!events.length) return { ok: false, error: 'There is nothing to export.' }

  const weeks = Math.floor(Number(options.weeks))
  if (!Number.isFinite(weeks) || weeks < 1 || weeks > 52) {
    return { ok: false, error: 'Weeks must be between 1 and 52.' }
  }

  const start = parseIsoDate(options.startDate)
  if (!start) return { ok: false, error: 'Choose a valid date for week 1.' }

  const monday = new Date(start.getFullYear(), start.getMonth(), start.getDate())
  const offset = (monday.getDay() + 6) % 7
  monday.setDate(monday.getDate() - offset)

  const warnings: string[] = []
  if (offset !== 0) {
    warnings.push(`The start date is not a Monday. Using ${formatIsoDate(monday)} as the Monday of week 1.`)
  }

  const end = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate())
  end.setDate(end.getDate() + (weeks - 1) * 7 + 6)

  const now = new Date()
  const stamp = `${now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}`
  const uidBase = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  const calendarName = escapeText(options.calendarName.trim() || 'Timetable')

  const reminderValue = options.reminderMinutes
  const reminderMinutes =
    typeof reminderValue === 'number' && Number.isFinite(reminderValue) && reminderValue >= 0
      ? Math.min(10080, Math.floor(reminderValue))
      : null

  const reminderTrigger =
    reminderMinutes === null
      ? null
      : reminderMinutes === 0
        ? 'PT0M'
        : reminderMinutes % 1440 === 0
          ? `-P${reminderMinutes / 1440}D`
          : reminderMinutes % 60 === 0
            ? `-PT${reminderMinutes / 60}H`
            : `-PT${reminderMinutes}M`

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//MICROPUE Tools//Timetable to ICS//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${calendarName}`
  ]

  events.forEach((event, index) => {
    const date = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate())
    date.setDate(date.getDate() + (event.weekday - 1))

    lines.push(
      'BEGIN:VEVENT',
      `UID:${uidBase}-${index}@tools.micropue.com.cn`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${timeStamp(date, event.startMinutes)}`,
      `DTEND:${timeStamp(date, event.endMinutes)}`,
      `SUMMARY:${escapeText(event.title)}`,
      'TRANSP:OPAQUE',
      'SEQUENCE:0'
    )
    if (weeks > 1) {
      lines.push(`RRULE:FREQ=WEEKLY;BYDAY=${WEEKDAY_CODES[event.weekday]};COUNT=${weeks}`)
    }
    if (reminderTrigger) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${escapeText(event.title)}`,
        `TRIGGER:${reminderTrigger}`,
        'END:VALARM'
      )
    }
    lines.push('END:VEVENT')
  })

  lines.push('END:VCALENDAR')

  const ics = `${lines.flatMap(foldLine).join('\r\n')}\r\n`

  return {
    ok: true,
    ics,
    startMonday: formatIsoDate(monday),
    endDate: formatIsoDate(end),
    eventCount: events.length,
    occurrenceCount: events.length * weeks,
    warnings
  }
}
