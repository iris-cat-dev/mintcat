import { StorageAPI } from "@/storage";

export class DialogGameService {
    public async getAllGames() {
        const gameDAO = await StorageAPI.getGames();
        return await gameDAO.getAllGames();
    }

    public async setGameActive(selectedGameId: number, installPath?: string): Promise<void> {
        const gameDAO = await StorageAPI.getGames();
        await gameDAO.setGameActive(selectedGameId, installPath);
    }
}
