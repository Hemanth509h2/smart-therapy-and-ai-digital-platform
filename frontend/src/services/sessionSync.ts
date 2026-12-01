import { doc, setDoc, onSnapshot } from 'firebase/firestore';
import { db } from '@/lib/firestore';

// Listen to session synchronization

// Update the session room's active therapy module

// Sync specific state updates from therapist/client inside active module
export function subscribeToModuleState(sessionId: string, moduleId: string, onUpdate: (state: any) => void) {
  const docRef = doc(db, 'moduleStates', `${sessionId}_${moduleId}`);
  return onSnapshot(docRef, (snapshot) => {
    if (snapshot.exists()) {
      onUpdate(snapshot.data()?.state);
    }
  });
}

export async function updateModuleState(sessionId: string, moduleId: string, state: any, updatedBy: string) {
  const docRef = doc(db, 'moduleStates', `${sessionId}_${moduleId}`);
  await setDoc(docRef, {
    state,
    updatedBy,
    updatedAt: new Date().toISOString()
  }, { merge: true });
}

// Initialize liveSession document if not exists
