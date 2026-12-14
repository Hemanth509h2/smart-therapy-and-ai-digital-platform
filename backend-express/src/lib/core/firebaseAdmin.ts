import { firebaseAuth, type FirebaseAuth } from '@/lib/core/firebaseAuth'
import { firestore, type Firestore } from '@/lib/core/firestore'

// Firebase Auth admin operations and Firestore, from server env credentials
// (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY).
// Both talk to Google's REST APIs instead of using firebase-admin, so they run
// on Cloudflare Workers as well as Node. The API matches firebase-admin's.

export function adminAuth(): FirebaseAuth {
  return firebaseAuth
}

export function adminDb(): Firestore {
  return firestore()
}
