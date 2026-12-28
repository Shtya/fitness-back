import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreatePlaceDto } from './map-place.dto';
import { MapPlacesService } from './map-places.service';

function setup(rows: any[]) {
	const match = (row: any, where: any) => Object.entries(where).every(([key, value]) => row[key] === value);
	const repo: any = {
		find: jest.fn(async ({ where }) => rows.filter((row) => match(row, where))),
		findOne: jest.fn(async ({ where }) => rows.find((row) => match(row, where)) ?? null),
		update: jest.fn(async (where, change) => rows.filter((row) => match(row, where)).forEach((row) => Object.assign(row, change))),
		save: jest.fn(async (row) => row),
		remove: jest.fn(),
	};
	repo.manager = { transaction: (run: any) => run({ getRepository: () => repo }) };
	return { service: new MapPlacesService(repo), repo };
}
const row = (id: string, more = {}) => ({ id, userId: 'me', tripOrder: null, doneAt: null, ...more });

describe('MapPlacesService', () => {
	it('never touches a place of someone else', async () => {
		const { service, repo } = setup([row('a', { userId: 'other', tripOrder: 0 })]);
		await expect(service.update('me', 'a', { name: 'x' })).rejects.toThrow('not found');
		await expect(service.remove('me', 'a')).rejects.toThrow('not found');
		await expect(service.setDone('me', 'a', true)).rejects.toThrow('not found');
		await expect(service.setTrip('me', ['a'])).rejects.toThrow('not found');
		expect(repo.save).not.toHaveBeenCalled();
		expect(repo.update).not.toHaveBeenCalled();
	});

	it('reorders the trip, keeps done stops done and clears what left', async () => {
		const done = new Date();
		const rows = [row('a', { tripOrder: 0, doneAt: done }), row('b', { tripOrder: 1, doneAt: done }), row('c')];
		await setup(rows).service.setTrip('me', ['c', 'a']);
		expect(rows.map((r) => [r.tripOrder, r.doneAt])).toEqual([[1, done], [null, null], [0, null]]);
	});

	it('only a stop of the trip can be finished', async () => {
		const { service } = setup([row('a'), row('b', { tripOrder: 0 })]);
		await expect(service.setDone('me', 'a', true)).rejects.toThrow('not in the trip');
		expect((await service.setDone('me', 'b', true)).doneAt).toBeInstanceOf(Date);
	});
});

describe('CreatePlaceDto', () => {
	const errors = (body: any) => validateSync(plainToInstance(CreatePlaceDto, body)).map((e) => e.property);
	it('accepts a full place and refuses a blank name, bad point or unknown ride', () => {
		const good = { name: 'Gym', lat: 30.04, lng: 31.23, rides: [{ mode: 'metro', text: 'Line 1' }] };
		expect(errors(good)).toEqual([]);
		expect(errors({ ...good, name: '  ', lat: 95, rides: [{ mode: 'rocket', text: '' }] })).toEqual(['name', 'lat', 'rides']);
	});
});
