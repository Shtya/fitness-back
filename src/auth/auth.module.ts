import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { AuthService } from './auth.service';
import { UserDirectoryController, UserDirectoryService } from './user-directory.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './strategies/jwt.strategy';
import { JwtAuthGuard } from './guard/jwt-auth.guard';
import { RolesGuard } from './guard/roles.guard';
import {  Notification, ExercisePlan, User } from 'entities/global.entity';
import { FoodSuggestion, MealPlan } from "entities/meal_plans.entity";
import { MailService } from 'common/nodemailer';
import { PageAccessModule } from '../page-access/page-access.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PageAccessModule,
    TypeOrmModule.forFeature([User , MealPlan , ExercisePlan , Notification , FoodSuggestion]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (cfg: ConfigService) => ({
        secret: cfg.get<string>('JWT_SECRET')!,
        signOptions: { expiresIn: cfg.get<string>('JWT_EXPIRE') || '1d' },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [AuthService, UserDirectoryService, JwtStrategy, JwtAuthGuard, RolesGuard , MailService],
  controllers: [AuthController, UserDirectoryController],
  exports: [AuthService],
})
export class AuthModule {}
