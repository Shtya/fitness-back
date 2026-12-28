import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreatePlaceDto, UpdatePlaceDto } from './map-place.dto';
import { MapPlace } from './map-place.entity';

export const MAX_PLACES = 500;

/** Places are private: every query is limited to the signed-in user's own rows. */
@Injectable()
export class MapPlacesService {
	constructor(@InjectRepository(MapPlace) private readonly places: Repository<MapPlace>) {}

	list(userId: string) {
		return this.places.find({ where: { userId }, order: { createdAt: 'DESC' } });
	}

	async create(userId: string, dto: CreatePlaceDto) {
		if ((await this.places.count({ where: { userId } })) >= MAX_PLACES) {
			throw new BadRequestException(`You can save up to ${MAX_PLACES} places`);
		}
		const { id } = await this.places.save(this.places.create({ ...dto, userId }));
		return this.own(userId, id);
	}

	async update(userId: string, id: string, dto: UpdatePlaceDto) {
		const place = await this.own(userId, id);
		for (const [key, value] of Object.entries(dto)) {
			if (value !== undefined && value !== null) place[key] = value;
		}
		return this.places.save(place);
	}

	async remove(userId: string, id: string) {
		await this.places.remove(await this.own(userId, id));
		return { ok: true };
	}

	/** Makes `ids`, in this order, the trip. A stop that was already in it keeps its done mark. */
	async setTrip(userId: string, ids: string[]) {
		await this.places.manager.transaction(async (manager) => {
			const repo = manager.getRepository(MapPlace);
			const mine = await repo.find({ where: { userId } });
			const known = new Set(mine.map((place) => place.id));
			if (ids.some((id) => !known.has(id))) throw new NotFoundException('Place not found');
			for (const place of mine) {
				const at = ids.indexOf(place.id);
				const tripOrder = at < 0 ? null : at;
				if (tripOrder === place.tripOrder) continue;
				const stays = tripOrder !== null && place.tripOrder !== null;
				await repo.update({ id: place.id, userId }, { tripOrder, doneAt: stays ? place.doneAt : null });
			}
		});
		return this.list(userId);
	}

	async setDone(userId: string, id: string, done: boolean) {
		const place = await this.own(userId, id);
		if (place.tripOrder === null) throw new BadRequestException('This place is not in the trip');
		place.doneAt = done ? place.doneAt || new Date() : null;
		return this.places.save(place);
	}

	private async own(userId: string, id: string) {
		const place = await this.places.findOne({ where: { id, userId } });
		if (!place) throw new NotFoundException('Place not found');
		return place;
	}
}
