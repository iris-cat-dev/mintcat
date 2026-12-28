import {sql} from 'drizzle-orm';
import {getDb} from './Client';

export class DatabaseInitializer {
    /** 仅在旧配置迁移结束后调用，避免提前插入默认配置影响导入。 */
    public static async ensureDefaultProfile(): Promise<void> {
        const db = await getDb();
        await db.run(sql`
            INSERT INTO profiles (name, display_name, game_id, user_id, is_active, description)
            SELECT 'default', 'Default Profile', 1, 1, true, 'Default mod configuration profile'
            WHERE NOT EXISTS (SELECT 1 FROM profiles)
        `);
    }
}
