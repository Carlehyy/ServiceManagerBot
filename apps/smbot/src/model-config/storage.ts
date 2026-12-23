import { AccountStorage } from "../config/account-storage.js"

export class ModelStorage extends AccountStorage {
  constructor(directory: string) { super(directory, "model-config") }
}
