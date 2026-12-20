import { Controller, Get } from '@nestjs/common';
import { AppService } from './app.service';

const clean = (value?: string) => String(value || '').trim() || null;

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  async getHello() {
    return {
      message: 'hello',
    };
  }

  /**
   * Public: what the mobile app compares its own version against.
   * MOBILE_LATEST_VERSION → "a new version is available" (can be skipped).
   * MOBILE_MIN_VERSION    → older versions must update before using the app.
   */
  @Get('public/app-version')
  appVersion() {
    return {
      latest: clean(process.env.MOBILE_LATEST_VERSION),
      minimum: clean(process.env.MOBILE_MIN_VERSION),
      androidUrl: clean(process.env.MOBILE_ANDROID_STORE_URL) || 'https://play.google.com/store/apps/details?id=com.so7bafit.app',
      // Without a link the iPhone app never shows the popup: default to the App Store page.
      iosUrl: clean(process.env.MOBILE_IOS_STORE_URL) || 'https://apps.apple.com/app/id6798836042',
      notes: clean(process.env.MOBILE_UPDATE_NOTES),
    };
  }
}
