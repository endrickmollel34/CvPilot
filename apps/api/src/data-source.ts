import 'reflect-metadata';
import { config } from 'dotenv';
import { resolve } from 'path';

// Load .env before process.env is read below — TypeORM CLI does not load it automatically
config({ path: resolve(__dirname, '../.env') });

import { DataSource } from 'typeorm';
import { databaseOptions } from './common/utils/database-options';

import { UserEntity } from './entities/user.entity';
import { ProfileEntity } from './entities/profile.entity';
import { CvEntity } from './entities/cv.entity';
import { AnalysisEntity } from './entities/analysis.entity';
import { AtsReportEntity } from './entities/ats-report.entity';
import { CoverLetterEntity } from './entities/cover-letter.entity';
import { SubscriptionEntity } from './entities/subscription.entity';
import { PaymentEntity } from './entities/payment.entity';
import { AuditLogEntity } from './entities/audit-log.entity';
import { NotificationEntity } from './entities/notification.entity';
import { TailoringEntity } from './entities/tailoring.entity';
import { CheckoutAttemptEntity } from './entities/checkout-attempt.entity';

export const AppDataSource = new DataSource({
  type: 'postgres',
  ...databaseOptions(process.env['DATABASE_URL'], process.env['NODE_ENV']),
  entities: [
    UserEntity,
    ProfileEntity,
    CvEntity,
    AnalysisEntity,
    AtsReportEntity,
    CoverLetterEntity,
    SubscriptionEntity,
    PaymentEntity,
    AuditLogEntity,
    NotificationEntity,
    TailoringEntity,
    CheckoutAttemptEntity,
  ],
  migrations: ['dist/migrations/*.js'],
  synchronize: false,
});
