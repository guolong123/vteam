"use client";

/**
 * DateTimePicker：项目内自绘的日期时间选择器。
 *
 * 为什么不用 <input type="datetime-local">：弹层由浏览器/系统渲染，无法跟随
 * vteam 的 dark/light 主题与 token，实测又丑又违和。
 *
 * 值与 <input type="datetime-local"> 兼容：`YYYY-MM-DDTHH:mm`（本地时间），
 * 消费方保存时自行 `new Date(value).toISOString()`。
 */
import { useState, type CSSProperties } from "react";
import {
  fontFamily,
  fontSize,
  neutral,
  radius,
  shadow,
  space,
} from "@/src/theme/tokens";

export interface DateTimePickerProps {
  /** `YYYY-MM-DDTHH:mm` 或空串。 */
  value: string;
  onChange: (value: string) => void;
  testid?: string;
}

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;
const MONTHS = [
  "1月",
  "2月",
  "3月",
  "4月",
  "5月",
  "6月",
  "7月",
  "8月",
  "9月",
  "10月",
  "11月",
  "12月",
] as const;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function toLocalValue(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseLocal(value: string): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function display(value: string): string {
  const d = parseLocal(value);
  return d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` : "";
}

const triggerStyle: CSSProperties = {
  fontFamily: fontFamily.body,
  width: "100%",
  boxSizing: "border-box",
  display: "flex",
  alignItems: "center",
  gap: space.sm,
  padding: `${space.sm}px ${space.md}px`,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[900],
  fontSize: fontSize.sm,
  cursor: "pointer",
  textAlign: "left",
};

const panelStyle: CSSProperties = {
  marginTop: space.xs,
  padding: space.md,
  borderRadius: radius.md,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  boxShadow: shadow.md,
  display: "flex",
  flexDirection: "column",
  gap: space.sm,
  fontFamily: fontFamily.body,
};

const iconButtonStyle: CSSProperties = {
  width: 26,
  height: 26,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  borderRadius: radius.sm,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[600],
  cursor: "pointer",
  fontSize: fontSize.sm,
  lineHeight: 1,
};

const selectStyle: CSSProperties = {
  fontFamily: fontFamily.body,
  fontSize: fontSize.sm,
  padding: `2px ${space.xs}px`,
  borderRadius: radius.sm,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[800],
};

const timeInputStyle: CSSProperties = {
  fontFamily: fontFamily.mono,
  fontSize: fontSize.sm,
  width: 52,
  padding: `3px ${space.xs}px`,
  borderRadius: radius.sm,
  border: `1px solid ${neutral[200]}`,
  backgroundColor: "var(--color-surface)",
  color: neutral[800],
  textAlign: "center",
};

const footerButtonStyle: CSSProperties = {
  fontFamily: fontFamily.body,
  fontSize: fontSize.xs,
  padding: `${space.xs}px ${space.sm}px`,
  borderRadius: radius.sm,
  border: "none",
  backgroundColor: "transparent",
  color: neutral[500],
  cursor: "pointer",
};

function CalendarIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden focusable="false">
      <rect
        x="2"
        y="3"
        width="12"
        height="11"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path d="M2 6.5h12M5.5 1.8v2.4M10.5 1.8v2.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export function DateTimePicker({ value, onChange, testid }: DateTimePickerProps) {
  const selected = parseLocal(value);
  const now = new Date();
  const [open, setOpen] = useState(false);
  const [viewYear, setViewYear] = useState(selected?.getFullYear() ?? now.getFullYear());
  const [viewMonth, setViewMonth] = useState(selected?.getMonth() ?? now.getMonth());
  const [hour, setHour] = useState(selected?.getHours() ?? 0);
  const [minute, setMinute] = useState(selected?.getMinutes() ?? 0);

  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const startWeekday = new Date(viewYear, viewMonth, 1).getDay();
  const cells: Array<number | null> = [
    ...Array.from({ length: startWeekday }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ];
  while (cells.length % 7 !== 0) cells.push(null);

  const openPicker = () => {
    const d = parseLocal(value);
    if (d) {
      setViewYear(d.getFullYear());
      setViewMonth(d.getMonth());
      setHour(d.getHours());
      setMinute(d.getMinutes());
    }
    setOpen((v) => !v);
  };

  const emit = (day: number, h = hour, m = minute) => {
    onChange(toLocalValue(new Date(viewYear, viewMonth, day, h, m, 0, 0)));
  };

  /** 时分变化：立即回写（没有已选日期时用今天），避免输入了却不生效。 */
  const updateTime = (h: number, m: number) => {
    setHour(h);
    setMinute(m);
    const base = selected ?? new Date();
    onChange(
      toLocalValue(
        new Date(
          base.getFullYear(),
          base.getMonth(),
          base.getDate(),
          h,
          m,
          0,
          0,
        ),
      ),
    );
  };

  const isSelected = (day: number): boolean =>
    selected !== null &&
    selected.getFullYear() === viewYear &&
    selected.getMonth() === viewMonth &&
    selected.getDate() === day;

  const isToday = (day: number): boolean =>
    now.getFullYear() === viewYear &&
    now.getMonth() === viewMonth &&
    now.getDate() === day;

  const yearOptions = Array.from(
    { length: 12 },
    (_, i) => now.getFullYear() - 1 + i,
  );
  if (!yearOptions.includes(viewYear)) yearOptions.push(viewYear);
  yearOptions.sort((a, b) => a - b);

  return (
    <div style={{ position: "relative", width: "100%" }}>
      <button
        type="button"
        data-testid={testid}
        aria-haspopup="dialog"
        aria-expanded={open}
        style={triggerStyle}
        onClick={openPicker}
      >
        <span style={{ color: neutral[500], display: "inline-flex" }}>
          <CalendarIcon />
        </span>
        <span
          style={{
            flex: 1,
            fontFamily: display(value) ? fontFamily.mono : fontFamily.body,
            color: display(value) ? neutral[900] : neutral[400],
          }}
        >
          {display(value) || "选择日期时间"}
        </span>
        <span style={{ color: neutral[400], fontSize: fontSize.xs }}>
          {open ? "▴" : "▾"}
        </span>
      </button>

      {open && (
        <div data-testid={testid ? `${testid}-panel` : undefined} style={panelStyle}>
          <div style={{ display: "flex", alignItems: "center", gap: space.xs }}>
            <button
              type="button"
              aria-label="上个月"
              style={iconButtonStyle}
              onClick={() =>
                viewMonth === 0
                  ? (setViewMonth(11), setViewYear((y) => y - 1))
                  : setViewMonth((m) => m - 1)
              }
            >
              ‹
            </button>
            <select
              aria-label="年份"
              style={selectStyle}
              value={viewYear}
              onChange={(e) => setViewYear(Number(e.target.value))}
            >
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}年
                </option>
              ))}
            </select>
            <select
              aria-label="月份"
              style={selectStyle}
              value={viewMonth}
              onChange={(e) => setViewMonth(Number(e.target.value))}
            >
              {MONTHS.map((m, i) => (
                <option key={m} value={i}>
                  {m}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label="下个月"
              style={iconButtonStyle}
              onClick={() =>
                viewMonth === 11
                  ? (setViewMonth(0), setViewYear((y) => y + 1))
                  : setViewMonth((m) => m + 1)
              }
            >
              ›
            </button>
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: fontSize.xs, color: neutral[500] }}>
              时间
            </span>
            <input
              aria-label="小时"
              type="number"
              min={0}
              max={23}
              value={hour}
              style={timeInputStyle}
              onChange={(e) =>
                updateTime(
                  Math.min(23, Math.max(0, Number(e.target.value) || 0)),
                  minute,
                )
              }
            />
            <span style={{ color: neutral[400] }}>:</span>
            <input
              aria-label="分钟"
              type="number"
              min={0}
              max={59}
              value={minute}
              style={timeInputStyle}
              onChange={(e) =>
                updateTime(
                  hour,
                  Math.min(59, Math.max(0, Number(e.target.value) || 0)),
                )
              }
            />
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, 1fr)",
              gap: 2,
              fontSize: fontSize.xs,
              color: neutral[400],
              textAlign: "center",
            }}
          >
            {WEEKDAYS.map((w) => (
              <div key={w} style={{ padding: "2px 0" }}>
                {w}
              </div>
            ))}
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(7, 1fr)",
              gap: 2,
            }}
          >
            {cells.map((day, i) => {
              if (day === null) return <div key={`empty-${i}`} />;
              const active = isSelected(day);
              return (
                <button
                  key={day}
                  type="button"
                  aria-label={`${viewYear}-${pad(viewMonth + 1)}-${pad(day)}`}
                  aria-pressed={active}
                  onClick={() => emit(day)}
                  style={{
                    height: 30,
                    borderRadius: radius.sm,
                    border: isToday(day)
                      ? `1px solid ${neutral[300]}`
                      : "1px solid transparent",
                    backgroundColor: active
                      ? "var(--color-accent-soft)"
                      : "transparent",
                    color: active ? "var(--color-accent-text)" : neutral[700],
                    fontWeight: active ? 700 : 400,
                    fontFamily: fontFamily.body,
                    fontSize: fontSize.sm,
                    cursor: "pointer",
                  }}
                >
                  {day}
                </button>
              );
            })}
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              borderTop: `1px solid ${neutral[100]}`,
              paddingTop: space.xs,
            }}
          >
            <button
              type="button"
              style={footerButtonStyle}
              onClick={() => {
                onChange("");
                setHour(0);
                setMinute(0);
                setOpen(false);
              }}
            >
              清除
            </button>
            <button
              type="button"
              style={footerButtonStyle}
              onClick={() => {
                const n = new Date();
                setViewYear(n.getFullYear());
                setViewMonth(n.getMonth());
                setHour(n.getHours());
                setMinute(n.getMinutes());
                onChange(toLocalValue(n));
              }}
            >
              今天
            </button>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              style={{
                ...footerButtonStyle,
                color: "var(--color-accent-text)",
                fontWeight: 600,
              }}
              onClick={() => {
                if (!selected) {
                  const n = new Date();
                  onChange(
                    toLocalValue(
                      new Date(
                        n.getFullYear(),
                        n.getMonth(),
                        n.getDate(),
                        hour,
                        minute,
                      ),
                    ),
                  );
                }
                setOpen(false);
              }}
            >
              确定
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
