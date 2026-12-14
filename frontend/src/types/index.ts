
export interface Participant {
  uid: string;
  name: string;
  role: 'therapist' | 'client';
  isOnline: boolean;
}

export interface SessionState {
  sessionId: string;
  activeModuleId: string | null;
  participants: Record<string, Participant>;
  currentState: any;
  timestamps: {
    createdAt: any;
    updatedAt: any;
  };
}
