import { z } from 'zod';

export type EnvSchema<T extends z.ZodRawShape> = z.ZodObject<T>;

export function loadEnv<T extends z.ZodRawShape>(schema: EnvSchema<T>, env = process.env): z.infer<typeof schema> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment variables: ${details}`);
  }

  return parsed.data;
}

export { z };
