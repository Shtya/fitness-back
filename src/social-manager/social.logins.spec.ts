import { seal, unseal } from './social.logins';

describe('saved sign-in details', () => {
	const secret = 'a-server-secret';
	const value = { login: 'demo@example.com', password: 'كلمة سر 123 "\\' };
	const sealed = seal(value, 'user:row', secret);

	it('opens for its own row, as it was written', () => expect(unseal(sealed, 'user:row', secret)).toEqual(value));
	it('shows nothing of it in the database', () => {
		expect(Buffer.from(sealed, 'base64').toString('latin1')).not.toContain('demo');
		expect(seal(value, 'user:row', secret)).not.toBe(sealed);
	});
	it('stays shut for another user, another server secret, or a changed text', () => {
		const raw = Buffer.from(sealed, 'base64');
		raw[raw.length - 1] ^= 1;
		expect(unseal(sealed, 'other:row', secret)).toBeNull();
		expect(unseal(sealed, 'user:row', 'another')).toBeNull();
		expect(unseal(raw.toString('base64'), 'user:row', secret)).toBeNull();
		expect(unseal('', 'user:row', secret)).toBeNull();
	});
});
