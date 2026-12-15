import { ForbiddenException } from '@nestjs/common';
import { UserRole } from 'entities/global.entity';
import { TenantStatus } from 'entities/tenant.entity';
import { TenantService } from './tenant.service';

const T = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;

function setup() {
  const tenants: any[] = [
    { id: T(9), slug: 'so7bafit', name: 'So7baFit Default', status: TenantStatus.ACTIVE, ownerUserId: null },
    { id: T(1), slug: 'alpha', name: 'Alpha LLC', status: TenantStatus.ACTIVE, ownerUserId: 'admin-a' },
    { id: T(2), slug: 'beta', name: 'Beta LLC', status: TenantStatus.ACTIVE, ownerUserId: 'admin-b' },
    { id: T(3), slug: 'gone', name: 'Gone LLC', status: TenantStatus.SUSPENDED, ownerUserId: 'admin-c' },
  ];
  const brandings: any[] = [
    { id: 'b9', tenantId: T(9), appName: 'So7baFit', brandingVersion: 1 },
    { id: 'b1', tenantId: T(1), appName: 'Alpha Gym', primaryColor: '#aa0000', brandingVersion: 4 },
    { id: 'b2', tenantId: T(2), appName: 'Beta Gym', primaryColor: '#00aa00', brandingVersion: 2 },
    { id: 'b3', tenantId: T(3), appName: 'Gone Gym', primaryColor: '#0000aa', brandingVersion: 2 },
  ];
  const users: any[] = [
    { id: 'admin-a', email: 'owner@alpha.test', role: UserRole.ADMIN, tenantId: T(1) },
    { id: 'admin-b', email: 'owner@beta.test', role: UserRole.ADMIN, tenantId: T(2) },
    { id: 'client-a', email: 'Client@Alpha.test', role: UserRole.CLIENT, tenantId: T(1), adminId: 'admin-a' },
    { id: 'client-b', email: 'client@beta.test', role: UserRole.CLIENT, tenantId: T(2), adminId: 'admin-b' },
    { id: 'client-new', email: 'new@alpha.test', role: UserRole.CLIENT, tenantId: null, adminId: 'admin-a' },
    { id: 'client-c', email: 'client@gone.test', role: UserRole.CLIENT, tenantId: T(3), adminId: 'admin-c' },
    { id: 'admin-lost', email: 'lost@nowhere.test', role: UserRole.ADMIN, tenantId: null },
    { id: 'twin-1', email: 'twin@x.test', role: UserRole.CLIENT, tenantId: T(1) },
    { id: 'twin-2', email: 'TWIN@x.test', role: UserRole.CLIENT, tenantId: T(2) },
  ];
  const find = (rows: any[]) => jest.fn(async ({ where }: any) => {
    const hit = rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v));
    return hit ? { ...hit } : null;
  });
  const audits: any[] = [];
  const userRepo: any = {
    createQueryBuilder: () => {
      let email = '';
      const qb: any = {
        where: (_sql: string, p: any) => ((email = p.email), qb),
        take: () => qb,
        getMany: async () => users.filter((u) => u.email.trim().toLowerCase() === email.toLowerCase()),
      };
      return qb;
    },
  };
  const tenantRepo: any = { findOne: find(tenants) };
  const brandingRepo: any = {
    findOne: find(brandings),
    create: (x: any) => ({ ...x }),
    save: jest.fn(async (row: any) => {
      const i = brandings.findIndex((b) => b.tenantId === row.tenantId);
      if (i >= 0) brandings[i] = { ...row };
      else brandings.push({ ...row });
      return { ...row };
    }),
  };
  const auditRepo: any = { create: (x: any) => x, save: async (x: any) => audits.push(x) };
  const service = new TenantService(tenantRepo, brandingRepo, auditRepo, {} as any, userRepo, {} as any, {} as any);
  const user = (id: string) => users.find((u) => u.id === id);
  return { service, user, tenantRepo, brandingRepo, audits };
}

describe('email lookup', () => {
  it('returns the look of the admin who owns the account', async () => {
    const { service } = setup();
    expect((await service.discoverByEmail('client@beta.test')).branding).toMatchObject({ appName: 'Beta Gym', colors: { primary: '#00aa00' } });
    expect((await service.discoverByEmail('  CLIENT@alpha.TEST ')).branding.appName).toBe('Alpha Gym');
  });

  it('finds the admin of a client who has no organization id yet', async () => {
    const { service } = setup();
    expect((await service.discoverByEmail('new@alpha.test')).branding.appName).toBe('Alpha Gym');
  });

  it.each([
    ['an unknown address', 'nobody@nowhere.test'],
    ['a suspended organization', 'client@gone.test'],
    ['two accounts that differ only by case', 'Twin@X.test'],
  ])('shows the platform look for %s', async (_label, email) => {
    const { service } = setup();
    expect((await service.discoverByEmail(email)).branding.appName).toBe('So7baFit');
  });

  it('has the same shape and the same number of queries whether or not the account exists', async () => {
    const shape = (v: any): any => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])])) : 0);
    const run = async (email: string) => {
      const { service, tenantRepo, brandingRepo } = setup();
      const out = await service.discoverByEmail(email);
      return { shape: shape(out), ok: out.ok, found: out.found, queries: [tenantRepo.findOne.mock.calls.length, brandingRepo.findOne.mock.calls.length] };
    };
    const known = await run('client@alpha.test');
    const unknown = await run('nobody@nowhere.test');
    expect({ ...unknown, queries: 0 }).toEqual({ ...known, queries: 0 });
    expect(Math.abs(unknown.queries[0] - known.queries[0])).toBeLessThanOrEqual(1);
    expect(unknown.queries[1]).toBe(known.queries[1]);
  });

  it('exposes no id, slug, status, token or account data', async () => {
    const { service } = setup();
    const text = JSON.stringify(await service.discoverByEmail('client@alpha.test'));
    for (const secret of [T(1), 'admin-a', 'client-a', 'Alpha LLC', '"slug"', '"status"', 'Token', '"id"', 'client@alpha']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('organization isolation', () => {
  it('a client reads only their own admin branding', async () => {
    const { service, user } = setup();
    expect((await service.getBrandingForUser(user('client-a'))).branding.appName).toBe('Alpha Gym');
    expect((await service.getBrandingForUser(user('client-b'))).branding.appName).toBe('Beta Gym');
    expect((await service.getBrandingForUser(user('client-new'))).branding.appName).toBe('Alpha Gym');
  });

  it("an admin's change reaches their clients and nobody else", async () => {
    const { service, user } = setup();
    const before = await service.getBrandingForUser(user('client-b'));
    await service.updateBranding(user('admin-a'), { appName: 'Alpha Two', settings: { style: { button: 'outline' } } });

    const a = await service.getBrandingForUser(user('client-a'));
    expect(a.branding).toMatchObject({ appName: 'Alpha Two', brandingVersion: 5, style: { button: 'outline' } });
    expect(await service.getBrandingForUser(user('client-b'))).toEqual(before);
  });

  it('an organization id smuggled into the body is never followed', async () => {
    const { service, user } = setup();
    await service.updateBranding(user('admin-a'), { primaryColor: '#123456', tenantId: T(2) } as any);
    expect((await service.getBrandingForUser(user('client-a'))).branding.colors.primary).toBe('#123456');
    expect((await service.getBrandingForUser(user('client-b'))).branding.colors.primary).toBe('#00aa00');
  });

  it('clients cannot change, reset or upload', async () => {
    const { service, user, brandingRepo } = setup();
    const client = user('client-a');
    await expect(service.updateBranding(client, { appName: 'x' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.resetBranding(client)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.setAssetUrl(client, 'logoLight', '/uploads/branding/x.png')).rejects.toBeInstanceOf(ForbiddenException);
    expect(brandingRepo.save).not.toHaveBeenCalled();
  });

  it('an admin without an organization does not edit the platform branding', async () => {
    const { service, user, brandingRepo } = setup();
    await expect(service.updateBranding(user('admin-lost'), { appName: 'x' })).rejects.toThrow('User has no tenant');
    expect(brandingRepo.save).not.toHaveBeenCalled();
  });
});

describe('saving', () => {
  it('clearing a field restores its default', async () => {
    const { service, user } = setup();
    const out = await service.updateBranding(user('admin-a'), { appName: null, tagline: null });
    expect(out.branding.appName).toBe('So7baFit');
  });

  it('reset restores defaults but the version still goes up', async () => {
    const { service, user } = setup();
    await service.updateBranding(user('admin-a'), { settings: { colors: { headerFrom: '#111111' } } });
    const out = await service.resetBranding(user('admin-a'));
    expect(out.branding.brandingVersion).toBe(6);
    expect(out.branding.colors).toMatchObject({ primary: '#2563eb', headerFrom: null });
  });

  it('stores and clears the header image, and refuses unknown image types', async () => {
    const { service, user } = setup();
    const admin = user('admin-a');
    expect((await service.setAssetUrl(admin, 'headerImage', '/uploads/branding/1-a.png')).branding.headerImageUrl).toBe('/uploads/branding/1-a.png');
    await service.updateBranding(admin, { settings: { style: { card: 'flat' } } });
    expect((await service.getBrandingForUser(admin)).branding.headerImageUrl).toBe('/uploads/branding/1-a.png');
    expect((await service.clearAsset(admin, 'headerImage')).branding.headerImageUrl).toBeNull();
    await expect(service.setAssetUrl(admin, 'customCssJson', 'x')).rejects.toThrow('Invalid asset type');
  });
});
