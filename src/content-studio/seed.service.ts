import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { CsStore, SYSTEM } from './cs.store';
import { FlowService } from './flow.service';
import { IdeasService } from './ideas.service';
import { QuranService } from './quran.service';

/** The verses are added as "not reviewed yet": the owner still has to check and mark each one. */
const IDEAS: { title: string; category: string; ayah?: [number, number, number?]; hint: string }[] = [
	{ title: 'ليه ربنا أقسم بالتين والزيتون؟', category: 'olive_quran', ayah: [95, 1], hint: 'سورة التين، ومعاها تفسير معتمد' },
	{ title: 'الشجرة اللي بتخرج من طور سيناء', category: 'olive_quran', ayah: [23, 20], hint: 'سورة المؤمنون آية 20، ومعاها تفسير معتمد' },
	{ title: 'يعني إيه "يكاد زيتها يضيء"؟', category: 'olive_quran', ayah: [24, 35], hint: 'سورة النور آية 35، ومعاها تفسير معتمد' },
	{ title: 'حديث "كلوا الزيت وادهنوا به" ودرجته', category: 'olive_quran', hint: 'دور على نص الحديث وراويه ودرجته في موقع حديث موثوق، وانقل الرابط' },
	{ title: 'معنى "الصمد"', category: 'deen', ayah: [112, 2], hint: 'سورة الإخلاص آية 2، ومعاها تفسير معتمد' },
	{ title: 'سنة قبل الأكل بننساها', category: 'deen', hint: 'أبواب الأطعمة في كتب الحديث، بالراوي والدرجة والرابط' },
	{ title: 'يعني إيه "بركة"؟', category: 'deen', hint: 'معجم لغوي أو كتاب مفردات القرآن' },
	{ title: 'أطعمة اتذكرت في القرآن', category: 'olive_quran', ayah: [80, 27, 31], hint: 'سورة عبس من 27 لـ31، ومعاها تفسير معتمد' },
	{ title: 'يعني إيه زيت "بكر ممتاز"؟', category: 'olive_oil', hint: 'مواصفة المجلس الدولي للزيتون' },
	{ title: 'غلطة في التخزين بتبوّظ الزيت', category: 'olive_oil', hint: 'مرجع عن أثر الضوء والحرارة والهوا على الزيت' },
];
const TASKS: [string, string][] = [['license', 'نعرف الأوراق المطلوبة لترخيص منتج غذائي'], ['license', 'نتأكد من جهة تسجيل المنتج الغذائي وشروطها'], ['trademark', 'نبحث لو الاسم متسجل قبل كده'], ['trademark', 'نقدم على تسجيل العلامة'], ['bottle', 'نختار عبوة غامقة تحمي الزيت من الضوء'], ['label', 'نجمع البيانات الإلزامية على الملصق'], ['label', 'نصمم الملصق'], ['pricing', 'نحسب تكلفة اللتر من العينة للتوصيل'], ['pricing', 'نقارن أسعار السوق']];

@Injectable()
export class SeedService implements OnApplicationBootstrap {
	private readonly logger = new Logger('ContentStudioSeed');
	constructor(private readonly store: CsStore, private readonly ideas: IdeasService, private readonly quran: QuranService, private readonly flow: FlowService) {}
	async onApplicationBootstrap() { await this.run().catch(e => this.logger.error(`First data: ${e?.message}`)); }

	/** Once per database. Deleting or archiving an idea later never brings it back. */
	async run() {
		if (!(await this.store.insertOnce('cs_settings', { key: 'seeded', value: { at: new Date().toISOString() } }))) return false;
		for (const i of [...IDEAS].reverse()) {
			const idea = await this.ideas.insert(SYSTEM, { title: i.title, category: i.category, source_hint: i.hint, origin: 'seed', wants_source: true });
			if (i.ayah) {
				const a = this.quran.ayah(i.ayah[0], i.ayah[1], i.ayah[2] || i.ayah[1]);
				const s = await this.store.insert('cs_sources', { kind: 'ayah', title: a.title, body: a.body, surah: a.surah, ayah_from: a.from, ayah_to: a.to, reference: 'مشروع تنزيل، الرسم العثماني', url: a.url, origin: 'seed' });
				await this.store.insert('cs_idea_sources', { idea_id: idea.id, source_id: s.id });
			}
			await this.flow.settle(idea.id);
		}
		for (const [k, [area, title]] of TASKS.entries()) await this.store.insert('cs_launch_tasks', { area, title, position: k });
		return true;
	}
}
