import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { streamResolvedAttachment } from './whatsapp-attachment-stream';

async function headersFor(mimeType: string) {
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-stream-')), 'f');
	fs.writeFileSync(file, '<script>1</script>');
	const headers: Record<string, string> = {};
	const res: any = { setHeader: (k: string, v: string) => (headers[k] = v), status: () => res };
	const out = await streamResolvedAttachment({ headers: {} } as any, res, { absolutePath: file, mimeType, fileName: 'f' }, 'x');
	out?.getStream().destroy();
	return headers;
}

describe('attachment headers', () => {
	it.each(['text/html', 'image/svg+xml', 'IMAGE/SVG+XML; charset=utf-8', 'text/javascript'])('only downloads %s', async type => {
		const h = await headersFor(type);
		expect(h['Content-Type']).toBe('application/octet-stream');
		expect(h['Content-Disposition']).toMatch(/^attachment/);
		expect(h['X-Content-Type-Options']).toBe('nosniff');
	});

	it('still shows photos in place', async () => {
		const h = await headersFor('image/jpeg');
		expect(h['Content-Type']).toBe('image/jpeg');
		expect(h['Content-Disposition']).toMatch(/^inline/);
	});
});
