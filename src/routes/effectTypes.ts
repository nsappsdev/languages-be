import { Prisma } from '@prisma/client';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate, AuthenticatedRequest } from '../middleware/authenticate';

const router = Router();
const fields = { id: true, name: true } as const;
const nameSchema = z.string()
  .transform(name => name.trim().replace(/\s+/gu, ' ').normalize('NFC'))
  .pipe(z.string().min(1).max(100).refine(name => !name.includes('\u0000')));
const createSchema = z.object({ name: nameSchema }).strict();

router.use(authenticate, (req: AuthenticatedRequest, res, next) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ message: 'Admin access required' });
  }
  next();
});

router.get('/', async (_req, res, next) => {
  try {
    const effectTypes = await prisma.effectType.findMany({ select: fields, orderBy: { nameKey: 'asc' } });
    res.json({ effectTypes });
  } catch (error) {
    next(error);
  }
});

router.post('/', async (req, res, next) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: 'Enter an effect name between 1 and 100 characters.' });
  }

  const { name } = parsed.data;
  try {
    const effectType = await prisma.effectType.create({
      data: { name, nameKey: name.toLowerCase() },
      select: fields,
    });
    res.status(201).json({ effectType });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return res.status(409).json({ message: 'An effect type with this name already exists.' });
    }
    next(error);
  }
});

export { router as effectTypesRouter };
