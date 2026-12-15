import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User, UserRole } from 'entities/global.entity';
import {
  Tenant,
  TenantBranding,
  TenantBrandingAudit,
  TenantLicenseAttempt,
  TenantStatus,
} from 'entities/tenant.entity';
import { mergeBrandingSettings } from './branding-settings';
import {
  anonymousBrandingPayload,
  DEFAULT_BRANDING,
  generateLicenseKey,
  hashLicenseKey,
  mergeBranding,
  publicBrandingPayload,
  slugifyTenant,
} from './tenant.defaults';
import { CreateTenantDto, UpdateTenantBrandingDto } from './dto/tenant.dto';

const DISCOVERY_TTL = '15m';
/** Matches no row; keeps the number of queries the same when there is nothing to look up. */
const NO_TENANT = '00000000-0000-0000-0000-000000000000';
const ASSET_TYPES = [
  'logoLight',
  'logoDark',
  'icon',
  'splashLogo',
  'loginBackground',
  'placeholderImage',
  'headerImage',
] as const;

export type BrandingAssetType = (typeof ASSET_TYPES)[number];

/** `headerImage` has no column of its own; it lives in `settings.images.header`. */
const ASSET_FIELD: Record<Exclude<BrandingAssetType, 'headerImage'>, keyof TenantBranding> = {
  logoLight: 'logoLightUrl',
  logoDark: 'logoDarkUrl',
  icon: 'iconUrl',
  splashLogo: 'splashLogoUrl',
  loginBackground: 'loginBackgroundUrl',
  placeholderImage: 'placeholderImageUrl',
};

@Injectable()
export class TenantService implements OnModuleInit {
  private readonly logger = new Logger(TenantService.name);

  constructor(
    @InjectRepository(Tenant) private readonly tenantRepo: Repository<Tenant>,
    @InjectRepository(TenantBranding) private readonly brandingRepo: Repository<TenantBranding>,
    @InjectRepository(TenantBrandingAudit) private readonly auditRepo: Repository<TenantBrandingAudit>,
    @InjectRepository(TenantLicenseAttempt) private readonly attemptRepo: Repository<TenantLicenseAttempt>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly jwt: JwtService,
    private readonly cfg: ConfigService,
  ) {}

  async onModuleInit() {
    try {
      await this.ensureDefaultTenant();
      await this.backfillUsersIfNeeded();
    } catch (e) {
      this.logger.warn(`Tenant bootstrap skipped: ${(e as Error)?.message || e}`);
    }
  }

  async ensureDefaultTenant() {
    let tenant = await this.tenantRepo.findOne({ where: { slug: 'so7bafit' } });
    if (!tenant) {
      tenant = await this.tenantRepo.save(
        this.tenantRepo.create({
          name: 'So7baFit Default',
          slug: 'so7bafit',
          status: TenantStatus.ACTIVE,
          ownerUserId: null,
        }),
      );
    }
    const branding = await this.brandingRepo.findOne({ where: { tenantId: tenant.id } });
    if (!branding) {
      await this.brandingRepo.save(
        this.brandingRepo.create({
          tenantId: tenant.id,
          ...DEFAULT_BRANDING,
        } as any),
      );
    }
    return tenant;
  }

  async backfillUsersIfNeeded() {
    const admins = await this.userRepo.find({ where: { role: UserRole.ADMIN } as any });
    for (const admin of admins) {
      let tenant = await this.tenantRepo.findOne({ where: { ownerUserId: admin.id } });
      if (!tenant) {
        const base = slugifyTenant(admin.email?.split('@')[0] || admin.name || 'org');
        let slug = `${base}-${admin.id.replace(/-/g, '').slice(0, 8)}`;
        let n = 0;
        while (await this.tenantRepo.findOne({ where: { slug } })) {
          n += 1;
          slug = `${base}-${n}`;
        }
        tenant = await this.tenantRepo.save(
          this.tenantRepo.create({
            name: admin.name || 'Organization',
            slug,
            status: TenantStatus.ACTIVE,
            ownerUserId: admin.id,
            ...(() => {
              const license = generateLicenseKey();
              return {
                licenseKeyHash: license.hash,
                licenseKeyPrefix: license.prefix,
                licenseInviteKey: license.raw,
                licenseActive: true,
              };
            })(),
          }),
        );
        await this.brandingRepo.save(
          this.brandingRepo.create({
            tenantId: tenant.id,
            ...DEFAULT_BRANDING,
            appName: admin.name || DEFAULT_BRANDING.appName,
            companyName: admin.name || DEFAULT_BRANDING.companyName,
          } as any),
        );
      }
      if (!admin.tenantId) {
        admin.tenantId = tenant.id;
        await this.userRepo.save(admin);
      }
    }

    const orphans = await this.userRepo
      .createQueryBuilder('u')
      .where('u.tenantId IS NULL')
      .getMany();
    if (!orphans.length) return;

    const defaultTenant = await this.ensureDefaultTenant();
    for (const user of orphans) {
      if (user.adminId) {
        const ownerTenant = await this.tenantRepo.findOne({ where: { ownerUserId: user.adminId } });
        user.tenantId = ownerTenant?.id || defaultTenant.id;
      } else {
        user.tenantId = defaultTenant.id;
      }
      await this.userRepo.save(user);
    }
  }

  resolveTenantIdFromUser(user: User): string | null {
    return user?.tenantId || null;
  }

  async assertUserInTenant(user: User, tenantId: string) {
    if (user.role === UserRole.SUPER_ADMIN) return;
    if (!user.tenantId || user.tenantId !== tenantId) {
      throw new ForbiddenException('Cross-tenant access denied');
    }
  }

  canManageBranding(user: User): boolean {
    return user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN;
  }

  private applyLicense(tenant: Tenant, license = generateLicenseKey()) {
    tenant.licenseKeyHash = license.hash;
    tenant.licenseKeyPrefix = license.prefix;
    tenant.licenseInviteKey = license.raw;
    tenant.licenseActive = true;
    return license;
  }

  private async resolveAdminTenant(user: User): Promise<Tenant> {
    if (!this.canManageBranding(user)) throw new ForbiddenException('Insufficient permissions');
    const tenantId = this.resolveTenantIdFromUser(user);
    if (!tenantId) throw new BadRequestException('No organization linked to this account');
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Organization not found');
    if (user.role !== UserRole.SUPER_ADMIN) {
      await this.assertUserInTenant(user, tenant.id);
    }
    return tenant;
  }

  /** Admin: view org license to share with new users (mobile/web discovery). */
  async getLicenseForAdmin(user: User) {
    const tenant = await this.resolveAdminTenant(user);
    let issued = false;
    // Legacy tenants only had a hash — issue a fresh shareable key once.
    if (!tenant.licenseInviteKey) {
      this.applyLicense(tenant);
      await this.tenantRepo.save(tenant);
      issued = true;
    }
    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      licenseKey: tenant.licenseInviteKey,
      licenseKeyPrefix: tenant.licenseKeyPrefix,
      licenseActive: tenant.licenseActive,
      licenseExpiresAt: tenant.licenseExpiresAt,
      issued,
    };
  }

  /** Admin: regenerate org license (invalidates the previous code). */
  async rotateLicenseForAdmin(user: User) {
    const tenant = await this.resolveAdminTenant(user);
    const license = this.applyLicense(tenant);
    await this.tenantRepo.save(tenant);
    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      licenseKey: license.raw,
      licenseKeyPrefix: license.prefix,
      licenseActive: true,
      rotated: true,
    };
  }

  /**
   * First step of signing in: which brand should the password screen wear?
   *
   * Registered, unregistered and suspended addresses all get the same status, the same
   * fields and the same number of queries; an address we cannot place gets the platform
   * look. The answer carries no organization id, token, client data or account status.
   */
  async discoverByEmail(email: string) {
    const typed = String(email || '').trim();
    const platform = await this.ensureDefaultTenant();

    // Same matching as login: ignore case and stray spaces, and never guess between two
    // accounts that differ only by case.
    const matches = await this.userRepo
      .createQueryBuilder('user')
      .where('LOWER(TRIM(user.email)) = LOWER(:email)', { email: typed })
      .take(2)
      .getMany();
    const user = matches.find((u) => u.email === typed) ?? (matches.length === 1 ? matches[0] : null);

    const tenant = await this.findTenantOfUser(user);
    const visible = tenant && tenant.status !== TenantStatus.SUSPENDED ? tenant : platform;
    const row = await this.brandingRepo.findOne({ where: { tenantId: visible.id } });

    // `found` is always true. App version 1.0.0 stops at the email screen when it is false.
    return { ok: true, found: true, ...anonymousBrandingPayload(mergeBranding(row)) };
  }

  /**
   * The organization a person belongs to. A client created since the last server start has no
   * tenantId yet (it is backfilled at boot), so fall back to the admin who owns the account.
   */
  private async findTenantOfUser(user: User | null): Promise<Tenant | null> {
    const byId = await this.tenantRepo.findOne({ where: { id: user?.tenantId || NO_TENANT } });
    if (byId) return byId;
    const ownerUserId = user?.role === UserRole.ADMIN ? user.id : user?.adminId;
    return this.tenantRepo.findOne({ where: { ownerUserId: ownerUserId || NO_TENANT } });
  }

  /** The only organization this person may read or edit. Never taken from the request. */
  private async brandingTenantFor(user: User): Promise<Tenant> {
    if (user.role === UserRole.SUPER_ADMIN) return this.ensureDefaultTenant();
    return (await this.findTenantOfUser(user)) ?? this.ensureDefaultTenant();
  }

  /** Same, for changes: an admin without an organization must not edit the platform's. */
  private async editableTenantFor(user: User): Promise<Tenant> {
    if (!this.canManageBranding(user)) throw new ForbiddenException('Insufficient permissions');
    if (user.role === UserRole.SUPER_ADMIN) return this.ensureDefaultTenant();
    const tenant = await this.findTenantOfUser(user);
    if (!tenant) throw new BadRequestException('User has no tenant');
    return tenant;
  }

  private async editableRow(tenantId: string): Promise<TenantBranding> {
    const row = await this.brandingRepo.findOne({ where: { tenantId } });
    return row ?? (this.brandingRepo.create({ tenantId, ...DEFAULT_BRANDING } as any) as unknown as TenantBranding);
  }

  /** The version only ever goes up, so a phone holding an older copy always notices. */
  private async saveBranding(user: User, tenant: Tenant, row: TenantBranding, action: string, before: unknown) {
    row.brandingVersion = Number(row.brandingVersion || 1) + 1;
    const saved = await this.brandingRepo.save(row);
    await this.auditRepo.save(
      this.auditRepo.create({
        tenantId: tenant.id,
        actorUserId: user.id,
        action,
        beforeJson: before as any,
        afterJson: saved as any,
      }),
    );
    return publicBrandingPayload(mergeBranding(saved), tenant);
  }

  async discoverByLicense(licenseKey: string, ip?: string) {
    const prefix = String(licenseKey || '').trim().slice(0, 8).toUpperCase();
    const hash = hashLicenseKey(licenseKey);
    const tenant = await this.tenantRepo.findOne({ where: { licenseKeyHash: hash } });

    if (!tenant || !tenant.licenseActive || tenant.status === TenantStatus.SUSPENDED) {
      await this.attemptRepo.save(
        this.attemptRepo.create({
          ip: ip || null,
          licensePrefix: prefix,
          success: false,
          reason: 'invalid_or_inactive',
        }),
      );
      throw new UnauthorizedException('Invalid organization code');
    }

    if (tenant.licenseExpiresAt && tenant.licenseExpiresAt.getTime() < Date.now()) {
      await this.attemptRepo.save(
        this.attemptRepo.create({
          ip: ip || null,
          licensePrefix: prefix,
          success: false,
          reason: 'expired',
        }),
      );
      throw new UnauthorizedException('Organization code expired');
    }

    await this.attemptRepo.save(
      this.attemptRepo.create({
        ip: ip || null,
        licensePrefix: prefix,
        success: true,
        reason: null,
      }),
    );

    const brandingRow = await this.brandingRepo.findOne({ where: { tenantId: tenant.id } });
    const branding = mergeBranding(brandingRow);
    const discoveryToken = this.jwt.sign(
      { typ: 'tenant_discovery', tenantId: tenant.id },
      {
        secret: this.cfg.get<string>('JWT_SECRET')!,
        expiresIn: DISCOVERY_TTL,
      },
    );

    return {
      ok: true,
      found: true,
      discoveryToken,
      ...publicBrandingPayload(branding, tenant),
    };
  }

  verifyDiscoveryToken(token?: string): { tenantId: string; email?: string } | null {
    if (!token) return null;
    try {
      const payload: any = this.jwt.verify(token, { secret: this.cfg.get<string>('JWT_SECRET')! });
      if (payload?.typ !== 'tenant_discovery' || !payload?.tenantId) return null;
      return { tenantId: payload.tenantId, email: payload.email };
    } catch {
      return null;
    }
  }

  async getPublicBrandingBySlug(slug: string) {
    const tenant = await this.tenantRepo.findOne({ where: { slug } });
    if (!tenant || tenant.status === TenantStatus.SUSPENDED) {
      throw new NotFoundException('Organization not found');
    }
    const brandingRow = await this.brandingRepo.findOne({ where: { tenantId: tenant.id } });
    return publicBrandingPayload(mergeBranding(brandingRow), tenant);
  }

  async getBrandingForUser(user: User) {
    const tenant = await this.brandingTenantFor(user);
    const row = await this.brandingRepo.findOne({ where: { tenantId: tenant.id } });
    return publicBrandingPayload(mergeBranding(row), tenant);
  }

  async getDefaults() {
    return { branding: mergeBranding(null) };
  }

  async updateBranding(user: User, dto: UpdateTenantBrandingDto) {
    const tenant = await this.editableTenantFor(user);
    const row = await this.editableRow(tenant.id);
    const before = { ...row };

    const { settings, ...fields } = dto;
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      // Clearing a field goes back to its default (several columns are NOT NULL).
      (row as any)[k] = v === null ? (DEFAULT_BRANDING as any)[k] ?? null : v;
    }
    row.tenantId = tenant.id; // whatever the body said
    if (settings) row.settings = mergeBrandingSettings(row.settings, settings) as any;
    return this.saveBranding(user, tenant, row, 'branding.update', before);
  }

  async resetBranding(user: User) {
    const tenant = await this.editableTenantFor(user);
    const row = await this.editableRow(tenant.id);
    const before = { ...row };
    const { brandingVersion: _keepCounting, ...defaults } = DEFAULT_BRANDING;
    Object.assign(row, defaults, { settings: {} });
    return this.saveBranding(user, tenant, row, 'branding.reset', before);
  }

  assertAssetType(assetType: string): asserts assetType is BrandingAssetType {
    if (!ASSET_TYPES.includes(assetType as BrandingAssetType)) {
      throw new BadRequestException(`Invalid asset type. Allowed: ${ASSET_TYPES.join(', ')}`);
    }
  }

  setAssetUrl(user: User, assetType: string, url: string) {
    return this.changeAsset(user, assetType, url);
  }

  clearAsset(user: User, assetType: string) {
    return this.changeAsset(user, assetType, null);
  }

  private async changeAsset(user: User, assetType: string, url: string | null) {
    const tenant = await this.editableTenantFor(user);
    this.assertAssetType(assetType);
    const row = await this.editableRow(tenant.id);
    if (assetType === 'headerImage') {
      row.settings = { ...mergeBrandingSettings(row.settings, {}), images: { header: url } };
    } else {
      (row as any)[ASSET_FIELD[assetType]] = url;
    }
    return this.saveBranding(user, tenant, row, `branding.asset.${assetType}`, null);
  }

  async createTenant(actor: User, dto: CreateTenantDto) {
    if (actor.role !== UserRole.SUPER_ADMIN) throw new ForbiddenException('Super admin only');
    const base = slugifyTenant(dto.slug || dto.name);
    let slug = base;
    let i = 0;
    while (await this.tenantRepo.findOne({ where: { slug } })) {
      i += 1;
      slug = `${base}-${i}`;
    }
    const license = generateLicenseKey();
    const tenant = await this.tenantRepo.save(
      this.tenantRepo.create({
        name: dto.name,
        slug,
        status: TenantStatus.ACTIVE,
        ownerUserId: dto.ownerUserId || null,
        primaryDomain: dto.primaryDomain || null,
        maxDevices: dto.maxDevices ?? null,
        licenseKeyHash: license.hash,
        licenseKeyPrefix: license.prefix,
        licenseInviteKey: license.raw,
        licenseActive: true,
      }),
    );
    await this.brandingRepo.save(
      this.brandingRepo.create({
        tenantId: tenant.id,
        ...DEFAULT_BRANDING,
        appName: dto.name,
        companyName: dto.name,
      } as any),
    );
    if (dto.ownerUserId) {
      await this.userRepo.update({ id: dto.ownerUserId }, { tenantId: tenant.id, adminId: dto.ownerUserId });
    }
    return {
      tenant: {
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        status: tenant.status,
        licenseKey: license.raw,
        licenseKeyPrefix: license.prefix,
      },
    };
  }

  async listTenants(actor: User) {
    if (actor.role !== UserRole.SUPER_ADMIN) throw new ForbiddenException('Super admin only');
    const tenants = await this.tenantRepo.find({ order: { created_at: 'DESC' } as any });
    const out = [];
    for (const t of tenants) {
      const usersCount = await this.userRepo.count({ where: { tenantId: t.id } as any });
      const branding = await this.brandingRepo.findOne({ where: { tenantId: t.id } });
      out.push({
        id: t.id,
        name: t.name,
        slug: t.slug,
        status: t.status,
        ownerUserId: t.ownerUserId,
        licenseKeyPrefix: t.licenseKeyPrefix,
        licenseActive: t.licenseActive,
        licenseExpiresAt: t.licenseExpiresAt,
        usersCount,
        brandingVersion: branding?.brandingVersion || 1,
        appName: branding?.appName,
      });
    }
    return { items: out };
  }

  async setTenantStatus(actor: User, tenantId: string, status: TenantStatus) {
    if (actor.role !== UserRole.SUPER_ADMIN) throw new ForbiddenException('Super admin only');
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant not found');
    tenant.status = status;
    await this.tenantRepo.save(tenant);
    return { id: tenant.id, status: tenant.status };
  }

  async rotateLicense(actor: User, tenantId: string) {
    if (actor.role !== UserRole.SUPER_ADMIN) throw new ForbiddenException('Super admin only');
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const license = this.applyLicense(tenant);
    await this.tenantRepo.save(tenant);
    return { id: tenant.id, licenseKey: license.raw, licenseKeyPrefix: license.prefix };
  }
}
