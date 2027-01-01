import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'crypto';
import { Repository } from 'typeorm';
import type { NewLoginDto, SaveLoginDto } from './social.dto';
import { SocialLogin } from './social.entity';
import { problem } from './social.service';

const MOST = 50;
interface Secret { login: string; password: string }

const keyOf = (secret: string) => createHash('sha256').update(`so7bafit:social-logins:${secret}`).digest();

/** `owner` ties the text to its row: moved to another row or another user, it does not open. */
export function seal(value: Secret, owner: string, secret: string) {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', keyOf(secret), iv);
	cipher.setAAD(Buffer.from(owner));
	const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

/** Null when it was locked with another server secret, or was changed or moved. */
export function unseal(sealed: string, owner: string, secret: string): Secret | null {
	try {
		const raw = Buffer.from(sealed, 'base64');
		const decipher = createDecipheriv('aes-256-gcm', keyOf(secret), raw.subarray(0, 12), { authTagLength: 16 });
		decipher.setAAD(Buffer.from(owner));
		decipher.setAuthTag(raw.subarray(12, 28));
		return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
	} catch {
		return null;
	}
}

/** The sign-in details a user keeps to remember them. Nothing here signs in with them. */
@Injectable()
export class SocialLogins {
	constructor(@InjectRepository(SocialLogin) private readonly logins: Repository<SocialLogin>, private readonly config: ConfigService) {}

	private secret() {
		const secret = this.config.get<string>('JWT_SECRET');
		if (!secret) throw new Error('JWT_SECRET is not set');
		return secret;
	}

	private open(row: SocialLogin) {
		return unseal(row.sealed, `${row.userId}:${row.id}`, this.secret());
	}

	private async mine(userId: string, id: string) {
		const row = await this.logins.findOneBy({ id, userId });
		if (!row) throw new NotFoundException();
		return row;
	}

	/** Never with the passwords: each one is asked for by itself. */
	async list(userId: string) {
		const rows = await this.logins.find({ where: { userId }, order: { createdAt: 'ASC' } });
		return rows.map(row => ({ id: row.id, name: row.name, login: this.open(row)?.login ?? null }));
	}

	async add(userId: string, dto: NewLoginDto) {
		if ((await this.logins.countBy({ userId })) >= MOST) throw problem('full');
		const id = randomUUID();
		await this.logins.insert({ id, userId, name: dto.name || '', sealed: seal({ login: dto.login, password: dto.password }, `${userId}:${id}`, this.secret()) });
		return this.list(userId);
	}

	/** Without a new password the old one stays. */
	async change(userId: string, id: string, dto: SaveLoginDto) {
		const row = await this.mine(userId, id);
		const password = dto.password || this.open(row)?.password;
		if (!password) throw problem('unreadable');
		await this.logins.update({ id, userId }, { name: dto.name || '', sealed: seal({ login: dto.login, password }, `${userId}:${id}`, this.secret()) });
		return this.list(userId);
	}

	async password(userId: string, id: string) {
		const secret = this.open(await this.mine(userId, id));
		if (!secret) throw problem('unreadable');
		return { password: secret.password };
	}

	async remove(userId: string, id: string) {
		await this.logins.delete({ id, userId });
		return this.list(userId);
	}
}
