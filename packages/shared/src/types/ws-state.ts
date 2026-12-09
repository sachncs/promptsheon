/** A versioned key-value entry of workspace state. */
export interface WsState {
  id: string;
  workspaceId: string;
  key: string;
  value: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}
