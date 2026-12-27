import { BaileysProvider } from './baileys.provider';

const PEER = '201011112222@s.whatsapp.net';
const GROUP = '120363000000000000@g.us';
const T = 1766800000;

function ingest(messages: any[]) {
	const provider = new BaileysProvider('account-deleted-history') as any;
	provider.socket = { user: { id: '201000000000:5@s.whatsapp.net' } };
	return { provider, list: provider.ingestHistoryRawMessages(messages) as any[] };
}

describe('messages deleted before the history sync', () => {
	it('keeps the empty entry of a deleted message, with its sender and time', () => {
		const { list } = ingest([
			{ key: { remoteJid: PEER, id: 'A1', fromMe: false }, messageTimestamp: T, messageStubType: 1 },
			{ key: { remoteJid: PEER, id: 'A2', fromMe: true }, messageTimestamp: T, messageStubType: 'REVOKE' },
		]);
		expect(list).toHaveLength(2);
		expect(list[0]).toMatchObject({ providerMessageId: 'A1', fromMe: false, text: null, attachments: [], deletedMode: 'everyone' });
		expect(list[0].timestamp.getTime()).toBe(T * 1000);
		expect(list[1]).toMatchObject({ providerMessageId: 'A2', fromMe: true, deletedMode: 'everyone' });
	});

	it('keeps the author of a message a group admin deleted', () => {
		const { list } = ingest([
			{ key: { remoteJid: GROUP, id: 'G1', fromMe: false }, participant: PEER, messageTimestamp: T, messageStubType: 132 },
			{
				key: { remoteJid: GROUP, id: 'DEL', fromMe: true },
				messageTimestamp: T,
				message: { protocolMessage: { type: 0, key: { remoteJid: GROUP, id: 'G2', fromMe: false, participant: PEER } } },
			},
		]);
		expect(list.map((m) => [m.providerMessageId, m.senderWaId, m.fromMe])).toEqual([
			['G1', PEER, false],
			['G2', PEER, false],
		]);
	});

	it('marks the message itself, content kept, when the same history has both', () => {
		const revoke = {
			key: { remoteJid: PEER, id: 'DEL', fromMe: false },
			messageTimestamp: T + 60,
			message: { protocolMessage: { type: 'REVOKE', key: { remoteJid: PEER, id: 'B1', fromMe: true } } },
		};
		const original = { key: { remoteJid: PEER, id: 'B1', fromMe: false }, messageTimestamp: T, message: { conversation: 'hello' } };
		for (const order of [[revoke, original], [original, revoke]]) {
			const { list } = ingest(order);
			expect(list).toHaveLength(1);
			expect(list[0]).toMatchObject({ providerMessageId: 'B1', text: 'hello', deletedMode: 'everyone' });
			expect(list[0].deletedAt.getTime()).toBe((T + 60) * 1000);
		}
	});

	it('leaves other empty entries and deleted stories out', () => {
		const { list } = ingest([
			{ key: { remoteJid: GROUP, id: 'J1' }, messageTimestamp: T, messageStubType: 27 },
			{ key: { remoteJid: PEER, id: 'E1' }, messageTimestamp: T },
			{ key: { remoteJid: 'status@broadcast', id: 'S1', participant: PEER }, messageTimestamp: T, messageStubType: 1 },
		]);
		expect(list).toEqual([]);
	});
});
