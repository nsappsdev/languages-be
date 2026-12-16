import cors from 'cors';
import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { config } from './config';
import { swaggerSpec } from './swagger/swagger';
import { authRouter } from './routes/auth';
import { lessonsRouter } from './routes/lessons';
import { analyticsRouter } from './routes/analytics';
import { learnersRouter } from './routes/learners';
import { progressRouter } from './routes/progress';
import { settingsRouter } from './routes/settings';
import { appVersionRouter } from './routes/appVersion';
import { textAuthoringRouter } from './routes/textAuthoring';
import { adminAudioAssetsRouter } from './routes/adminAudioAssets';
import { readerRouter } from './routes/reader';
import { vocabularyLibraryRouter } from './routes/vocabularyLibrary';
import { readerFontsRouter } from './routes/readerFonts';
import { effectTypesRouter } from './routes/effectTypes';

export function createApp() {
  const app = express();

  app.use(express.json({ limit: '5mb' }));
  app.use(
    cors({
      origin: config.allowedOrigins,
      credentials: true,
    }),
  );

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
  app.use('/api', authRouter);
  app.use('/api', lessonsRouter);
  app.use('/api', analyticsRouter);
  app.use('/api', learnersRouter);
  app.use('/api', progressRouter);
  app.use('/api', settingsRouter);
  app.use('/api', appVersionRouter);
  app.use('/api', textAuthoringRouter);
  app.use('/api', adminAudioAssetsRouter);
  app.use('/api', readerRouter);
  app.use('/api', vocabularyLibraryRouter);
  app.use('/api', readerFontsRouter);
  app.use('/api/admin/effect-types', effectTypesRouter);

  return app;
}
