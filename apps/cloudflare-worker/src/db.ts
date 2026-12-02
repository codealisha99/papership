import { prisma } from "@papership/database";

export { prisma };

export function getPrisma(_connectionString?: string) {
  return prisma;
}
