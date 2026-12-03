// 獨立成小模組,讓 App.tsx 判斷 onboarding 狀態時不必靜態載入 OnboardingPage(可 lazy)。
export const ONBOARDED_KEY = "cp.onboarded";

export function isOnboarded(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === "1";
  } catch {
    return false;
  }
}

export function markOnboarded() {
  localStorage.setItem(ONBOARDED_KEY, "1");
}
