import { WhatsAppSyncService } from './whatsapp-sync.service';

/**
 * Group members listed by a hidden WhatsApp id (…@lid): the details endpoint resolves each one's
 * phone number, name and photo instead of returning the bare id.
 */
describe('group members as people', () => {
	const ACCOUNT = 'acc-1';
	const describe_ = (WhatsAppSyncService.prototype as any).describeGroupParticipants;

	const make = ({
		lidToPhone = {} as Record<string, string>,
		providerNames = {} as Record<string, string>,
		savedUnderId = [] as any[],
		savedUnderPhone = [] as any[],
	} = {}) => {
		const builder: any = {
			where: () => builder,
			andWhere: () => builder,
			getMany: async () => savedUnderPhone,
		};
		return {
			providers: {
				getProvider: () => ({
					phoneForWaId: (id: string) => lidToPhone[id] || null,
					nameForWaId: (id: string) => providerNames[id] || null,
				}),
			},
			contactRepo: {
				find: async () => savedUnderId,
				createQueryBuilder: () => builder,
			},
		};
	};
	const run = (self: any, participants: any[]) => describe_.call(self, ACCOUNT, participants);

	it('resolves a hidden id to the phone number and the saved contact name and photo', async () => {
		const self = make({
			lidToPhone: { '127796886130870@lid': '201012345678' },
			savedUnderPhone: [
				{ waId: '201012345678@s.whatsapp.net', phoneNumber: '+20 101 234 5678', name: 'Mona Adel', avatarUrl: '/a/mona.jpg' },
			],
		});
		const [member] = await run(self, [{ waId: '127796886130870@lid', displayName: null }]);
		expect(member.phoneNumber).toBe('201012345678');
		expect(member.displayName).toBe('Mona Adel');
		expect(member.avatarUrl).toBe('/a/mona.jpg');
	});

	it('takes the number straight from a phone id', async () => {
		const [member] = await run(make(), [{ waId: '201099998888@s.whatsapp.net', displayName: 'Ali' }]);
		expect(member.phoneNumber).toBe('201099998888');
		expect(member.displayName).toBe('Ali');
	});

	it('uses a contact saved under the hidden id itself', async () => {
		const self = make({
			savedUnderId: [{ waId: '55@lid', phoneNumber: '201055555555', name: 'Saved Under Lid', avatarUrl: null }],
		});
		const [member] = await run(self, [{ waId: '55@lid', displayName: null }]);
		expect(member.phoneNumber).toBe('201055555555');
		expect(member.displayName).toBe('Saved Under Lid');
	});

	it('never turns a hidden id into a phone number when nothing is known', async () => {
		const [member] = await run(make(), [{ waId: '272038852091519@lid', displayName: null }]);
		expect(member.phoneNumber).toBeNull();
		expect(member.displayName).toBeNull();
		expect(member.avatarUrl).toBeNull();
	});

	it("falls back to the provider's name for the member", async () => {
		const self = make({ providerNames: { '9@lid': 'Profile Name' } });
		const [member] = await run(self, [{ waId: '9@lid', displayName: null }]);
		expect(member.displayName).toBe('Profile Name');
	});
});
