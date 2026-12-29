import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export const PLACE_ICONS = [
	'pin', 'home', 'work', 'company', 'client', 'gym', 'stand', 'station', 'hospital', 'pharmacy',
	'land', 'mosque', 'school', 'bank', 'shop', 'food', 'cafe', 'fuel', 'parking',
] as const;
export const PLACE_COLORS = ['blue', 'green', 'orange', 'red', 'purple', 'gray'] as const;
export const RIDE_MODES = ['walk', 'metro', 'microbus', 'bus', 'taxi', 'car', 'motorbike', 'train'] as const;

/** One leg of the way to a place: what to ride, and any detail (line, where to get off, fare). */
export interface PlaceRide {
	mode: (typeof RIDE_MODES)[number];
	text: string;
}

@Entity('map_places')
export class MapPlace {
	@PrimaryGeneratedColumn('uuid')
	id: string;

	@Index()
	@Column({ name: 'user_id', type: 'uuid' })
	userId: string;

	@Column({ type: 'varchar', length: 120 })
	name: string;

	@Column({ type: 'double precision' })
	lat: number;

	@Column({ type: 'double precision' })
	lng: number;

	@Column({ type: 'varchar', length: 16, default: 'pin' })
	icon: string;

	@Column({ type: 'varchar', length: 16, default: 'blue' })
	color: string;

	@Column({ type: 'text', default: '' })
	notes: string;

	@Column({ type: 'jsonb', default: () => "'[]'" })
	rides: PlaceRide[];

	/** Places he goes to all the time: they stand out on the map. */
	@Column({ type: 'boolean', default: false })
	favorite: boolean;

	/** Position in today's trip; null when the place is only saved. */
	@Column({ name: 'trip_order', type: 'int', nullable: true })
	tripOrder: number | null;

	/** When this stop of the trip was finished. */
	@Column({ name: 'done_at', type: 'timestamptz', nullable: true })
	doneAt: Date | null;

	@CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
	createdAt: Date;

	@UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
	updatedAt: Date;
}
