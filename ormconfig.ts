import { DataSource } from 'typeorm';
import * as dotenv from 'dotenv';

dotenv.config();

export const AppDataSource = new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/ddr_db',
  ssl: process.env.SSL === 'production',
  entities: [],
  migrations: ['migrations/*.ts'],
  synchronize: false, // Set to false for migrations
  logging: true,
});
