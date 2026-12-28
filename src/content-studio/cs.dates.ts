export const ZONE = 'Africa/Cairo';
const parts = (date: Date) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map(p => [p.type, p.value]));

/** YYYY-MM-DD in Cairo. */
export const cairoDay = (date = new Date()) => { const p = parts(date); return `${p.year}-${p.month}-${p.day}`; };
/** YYYY-MM-DDTHH:mm in Cairo. */
export const cairoLocal = (date: Date) => { const p = parts(date); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; };

/** A Cairo wall-clock time as an instant. Correct across Egypt's summer time changes. */
export function cairoToUtc(local: string): Date {
	const wall = Date.parse(`${local.slice(0, 16)}:00Z`);
	let utc = wall;
	for (let i = 0; i < 2; i++) utc = wall - (Date.parse(`${cairoLocal(new Date(utc))}:00Z`) - utc);
	return new Date(utc);
}
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
/** The studio's week starts on Saturday. */
export const weekStart = (day: string) => addDays(day, -((weekday(day) + 1) % 7));

const hijriFormat = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric' });
export const HIJRI_MONTHS = ['محرم', 'صفر', 'ربيع الأول', 'ربيع الآخر', 'جمادى الأولى', 'جمادى الآخرة', 'رجب', 'شعبان', 'رمضان', 'شوال', 'ذو القعدة', 'ذو الحجة'];

/** Umm al-Qura estimate, moved by the user's correction (-2..2 days). */
export function hijri(day: string, offset = 0) {
	const p = Object.fromEntries(hijriFormat.formatToParts(new Date(`${addDays(day, offset)}T12:00:00Z`)).map(x => [x.type, x.value]));
	const month = Number(p.month);
	return { day: Number(p.day), month, year: Number.parseInt(p.year, 10), label: `${Number(p.day)} ${HIJRI_MONTHS[month - 1]}` };
}

export function occasionsOn(day: string, offset = 0, season = { from: '10-01', to: '12-31' }): { key: string; title: string }[] {
	const h = hijri(day, offset);
	const out: { key: string; title: string }[] = [];
	if (h.month === 9) out.push({ key: 'ramadan', title: `رمضان ${h.day}` });
	if (h.month === 10 && h.day <= 3) out.push({ key: 'eid_fitr', title: 'عيد الفطر' });
	if (h.month === 12 && h.day <= 9) out.push({ key: 'dhul_hijja', title: h.day === 9 ? 'يوم عرفة' : 'عشر ذي الحجة' });
	if (h.month === 12 && h.day >= 10 && h.day <= 13) out.push({ key: 'eid_adha', title: 'عيد الأضحى' });
	if (h.month === 1 && h.day === 10) out.push({ key: 'ashura', title: 'عاشوراء' });
	if (weekday(day) === 5) out.push({ key: 'friday', title: 'الجمعة' });
	const md = day.slice(5);
	if (season.from <= season.to ? md >= season.from && md <= season.to : md >= season.from || md <= season.to) out.push({ key: 'olive_season', title: 'موسم عصر الزيتون' });
	return out;
}
