import { UserRole } from 'entities/global.entity';
import { BodyMeasurementService } from './body-measurement.service';

const client = { id: 'c', role: UserRole.CLIENT };

function setup(existing: any) {
	const measurements = { findOne: jest.fn(async () => existing), create: (x: any) => ({ ...x }), save: async (x: any) => x };
	const users = { findOne: async () => client };
	return new BodyMeasurementService(measurements as any, users as any, {} as any);
}

describe('saving a body scan', () => {
	it('keeps the weight already saved for that day', async () => {
		const saved = await setup({ id: 'm', date: '2026-01-01', weight: '72.50', waist: '90' }).save(client, 'c', { date: '2026-01-01', waist: 80, replaceExisting: true } as any);
		expect([saved?.weight, saved?.waist]).toEqual([72.5, 80]);
	});

	it('takes the weight when one is sent', async () => {
		const saved = await setup({ id: 'm', date: '2026-01-01', weight: '72.50' }).save(client, 'c', { date: '2026-01-01', weight: 70, replaceExisting: true } as any);
		expect(saved?.weight).toBe(70);
	});
});
