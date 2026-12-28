import { MetaWhatsAppCloudApiService } from '../services/meta-whatsapp-cloud-api.service';
import { SO7BA_META_TEMPLATE_SEEDS } from './so7ba-meta-templates.seed';

describe('ready templates', () => {
	const ready = SO7BA_META_TEMPLATE_SEEDS.filter(t => t.ready);

	it('has marketing and utility, each in Arabic and English', () => {
		expect(ready.map(t => `${t.category} ${t.language}`).sort()).toEqual(['MARKETING ar', 'MARKETING en_US', 'UTILITY ar', 'UTILITY en_US']);
		expect(new Set(SO7BA_META_TEMPLATE_SEEDS.map(t => t.name)).size).toBe(SO7BA_META_TEMPLATE_SEEDS.length);
	});

	it.each(ready.map(t => [t.name, t] as const))("%s fits Meta's limits", (_name, t) => {
		expect(t.bodyText.length).toBeLessThanOrEqual(1024);
		expect(t.headerText.length).toBeLessThanOrEqual(60);
		expect(t.footerText.length).toBeLessThanOrEqual(60);
		expect(t.buttons.filter(b => b.type === 'URL')).toHaveLength(2);
		for (const b of t.buttons) expect(b.text.length).toBeLessThanOrEqual(25);
		expect(t.buttons.some(b => b.url?.endsWith('#video'))).toBe(true);

		const build = MetaWhatsAppCloudApiService.prototype.buildMessageTemplateComponents;
		const parts = build.call(Object.create(MetaWhatsAppCloudApiService.prototype), t);
		expect(parts.map((p: any) => p.type)).toEqual(['HEADER', 'BODY', 'FOOTER', 'BUTTONS']);
		expect(parts[3].buttons).toHaveLength(5);
	});
});
