/** One arm of a multi-armed bandit with its weight, pulls and wins. */
export interface BanditArm {
  id: string;
  armId: string;
  capabilityId: string;
  name: string;
  weight: number;
  pulls: number;
  wins: number;
  createdAt: string;
  updatedAt: string;
}

/** The arms and algorithm of a capability's bandit. */
export interface BanditState {
  id: string;
  capabilityId: string;
  algorithm: string;
  arms: BanditArm[];
  createdAt: string;
  updatedAt: string;
}
