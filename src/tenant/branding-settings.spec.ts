import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { defaultBrandingSettings, mergeBrandingSettings, sanitizeBrandingSettings } from './branding-settings';
import { assertBrandingImage, BRANDING_IMAGE_MAX_BYTES, detectImageExtension } from './branding-image';
import { DiscoveryRateLimitGuard, WindowCounter } from './discovery-rate-limit.guard';
import { DEFAULT_BRANDING, mergeBranding } from './tenant.defaults';
import { UpdateTenantBrandingDto } from './dto/tenant.dto';

const problems = async (input: object) => {
  const dto = plainToInstance(UpdateTenantBrandingDto, input);
  return { dto, errors: await validate(dto, { whitelist: true, forbidNonWhitelisted: true }) };
};

describe('branding defaults', () => {
  it.each([null, undefined, {}, [], 'junk', 7])('gives a complete set of options for %p', (value) => {
    expect(sanitizeBrandingSettings(value)).toEqual(defaultBrandingSettings());
  });

  it('keeps the good parts of a partly broken row', () => {
    const out = sanitizeBrandingSettings({
      colors: { headerFrom: '#123456', headerTo: 'javascript:alert(1)' },
      style: { button: 'outline', card: 'spiky' },
      texts: { en: { welcomeTitle: '  Hi  ', loginTitle: 42 } },
      contact: { whatsapp: '+20 100-123 4567', instagram: 'http://insecure.example' },
    });
    expect(out.colors).toMatchObject({ headerFrom: '#123456', headerTo: null });
    expect(out.style).toEqual({ button: 'outline', card: 'raised', shadow: 'soft' });
    expect(out.texts.en).toMatchObject({ welcomeTitle: 'Hi', loginTitle: null });
    expect(out.contact).toMatchObject({ whatsapp: '+201001234567', instagram: null });
  });

  it('never lets navigation lose a key, repeat one, hide the profile, or keep fewer than two tabs', () => {
    const { navigation } = sanitizeBrandingSettings({
      navigation: {
        tabs: [
          { key: 'MyNutrition', visible: false },
          { key: 'MyNutrition', visible: true },
          { key: 'AdminPanel', visible: true },
          { key: 'Chat', visible: false },
          { key: 'MyWorkouts', visible: false },
          { key: 'Workspace', visible: false },
        ],
        menu: [{ key: 'MyProfile', visible: false }],
      },
    });
    expect(navigation.tabs.map((t) => t.key)).toEqual(['MyNutrition', 'Chat', 'MyWorkouts', 'Workspace']);
    expect(navigation.tabs.filter((t) => t.visible)).toHaveLength(2);
    expect(navigation.menu[0]).toEqual({ key: 'MyProfile', visible: true });
    expect(navigation.menu).toHaveLength(8);
  });

  it('a patch changes only what it names', () => {
    const saved = mergeBrandingSettings({}, { colors: { headerFrom: '#111111' }, texts: { ar: { loginTitle: 'أهلاً' } } });
    const next = mergeBrandingSettings(saved, { colors: { headerTo: '#222222' } });
    expect(next.colors).toMatchObject({ headerFrom: '#111111', headerTo: '#222222' });
    expect(next.texts.ar.loginTitle).toBe('أهلاً');
    expect(mergeBrandingSettings(next, { colors: { headerFrom: null } }).colors.headerFrom).toBeNull();
  });

  it("never shows the platform's names next to an organization's own app name", () => {
    for (const row of [{ appName: 'Gym' }, { ...DEFAULT_BRANDING, appName: 'Gym' }]) {
      expect(mergeBranding(row as any)).toMatchObject({ shortName: 'Gym', companyName: 'Gym', tagline: null });
    }
    expect(mergeBranding({ appName: 'Gym', shortName: 'G', tagline: 'Lift' } as any)).toMatchObject({ shortName: 'G', tagline: 'Lift' });
    expect(mergeBranding(null)).toMatchObject({ shortName: 'So7ba', companyName: 'So7baFit' });
  });

  it('replaces an invalid saved color, font or empty name with the default', () => {
    const out = mergeBranding({ primaryColor: 'red;}', fontFamily: 'Comic Sans', appName: '', secondaryColor: '#abc' } as any);
    expect(out.primaryColor).toBe(DEFAULT_BRANDING.primaryColor);
    expect(out.fontFamily).toBe('Inter');
    expect(out.appName).toBe(DEFAULT_BRANDING.appName);
    expect(out.secondaryColor).toBe('#abc');
  });
});

describe('branding validation', () => {
  it('accepts a full, valid update and tidies it', async () => {
    const { dto, errors } = await problems({
      appName: ' Power Gym ',
      supportEmail: '',
      websiteUrl: 'power.example',
      primaryColor: '#ff0000',
      arabicFontFamily: 'Tajawal',
      settings: {
        colors: { navBackground: '#000', headerFrom: null },
        contact: { whatsapp: '+20 100 123 4567', instagram: 'instagram.com/power' },
        texts: { ar: { welcomeTitle: 'أهلاً' } },
        navigation: { tabs: [{ key: 'Chat', visible: true }] },
      },
    });
    expect(errors).toEqual([]);
    expect(dto).toMatchObject({ appName: 'Power Gym', supportEmail: null, websiteUrl: 'https://power.example' });
    expect(dto.settings?.contact).toMatchObject({ whatsapp: '+201001234567', instagram: 'https://instagram.com/power' });
  });

  it.each([
    [{ primaryColor: 'red' }],
    [{ primaryColor: '#12345g' }],
    [{ websiteUrl: 'javascript:alert(1)' }],
    [{ supportEmail: 'not-an-email' }],
    [{ appName: 'x'.repeat(161) }],
    [{ fontFamily: 'Comic Sans' }],
    [{ cardRadius: 999 }],
    [{ tenantId: '11111111-1111-4111-8111-111111111111' }],
    [{ logoLightUrl: 'https://evil.example/x.png' }],
    [{ settings: { colors: { headerFrom: 'blue' } } }],
    [{ settings: { colors: { unknownColor: '#ffffff' } } }],
    [{ settings: { style: { button: 'spiky' } } }],
    [{ settings: { texts: { en: { welcomeTitle: 'x'.repeat(61) } } } }],
    [{ settings: { contact: { instagram: 'javascript:alert(1)' } } }],
    [{ settings: { contact: { whatsapp: 'call me' } } }],
    [{ settings: { navigation: { tabs: [{ key: 'AdminPanel', visible: true }] } } }],
    [{ settings: { images: { header: 'https://evil.example/x.png' } } }],
  ])('rejects %j', async (input) => {
    expect((await problems(input)).errors.length).toBeGreaterThan(0);
  });
});

describe('branding images', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);

  it('goes by the bytes of the file', () => {
    expect(detectImageExtension(png)).toBe('png');
    expect(detectImageExtension(Buffer.from('RIFF1234WEBPVP8 '))).toBe('webp');
    expect(detectImageExtension(Buffer.from('<svg onload="alert(1)"></svg>'))).toBeNull();
    expect(detectImageExtension(Buffer.from('<html><script>1</script>'))).toBeNull();
  });

  it('refuses missing, disguised and oversized files', () => {
    expect(() => assertBrandingImage(undefined)).toThrow('File required');
    expect(() => assertBrandingImage({ buffer: Buffer.from('<html>pretending to be png</html>') })).toThrow('Only PNG');
    expect(() => assertBrandingImage({ buffer: Buffer.concat([png, Buffer.alloc(BRANDING_IMAGE_MAX_BYTES)]) })).toThrow('3 MB');
  });
});

describe('discovery rate limit', () => {
  it('counts per address and opens again after the window', () => {
    const counter = new WindowCounter(2, 1000);
    expect([counter.hit('a', 0), counter.hit('a', 1), counter.hit('b', 1)]).toEqual([0, 0, 0]);
    expect(counter.hit('a', 2)).toBe(1);
    expect(counter.hit('a', 1001)).toBe(0);
  });

  it('does not grow without bound', () => {
    const counter = new WindowCounter(1, 60_000, 10);
    for (let i = 0; i < 500; i += 1) counter.hit(`ip-${i}`, 0);
    expect((counter as any).windows.size).toBeLessThanOrEqual(10);
  });

  it('answers 429 with Retry-After and ignores a forged forwarding header', () => {
    const guard = new DiscoveryRateLimitGuard();
    const setHeader = jest.fn();
    const call = (i: number) =>
      guard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({ ip: '1.2.3.4', headers: { 'x-forwarded-for': `9.9.9.${i}` } }),
          getResponse: () => ({ setHeader }),
        }),
      } as any);
    for (let i = 0; i < 20; i += 1) expect(call(i)).toBe(true);
    expect(() => call(21)).toThrow('Too many attempts');
    expect(setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });
});
