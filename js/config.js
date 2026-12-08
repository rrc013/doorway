// Doorway settings. Fill these in during setup (see SETUP.md).
// While supabaseUrl is empty, the app runs in demo mode with sample people.

export const CONFIG = {
  firmName: "Inspired Vision Accounting",

  // Supabase: Project Settings > API
  supabaseUrl: "",       // e.g. "https://abcd1234.supabase.co"
  supabaseAnonKey: "",   // the "anon public" key

  // Your Google Workspace domain, e.g. "inspiredvisionaccounting.com".
  // Pre-selects firm accounts on the Google sign-in screen.
  workspaceDomain: "",

  // Loom: developer portal > your app > Public App ID. Leave empty to hide Loom.
  loomPublicAppId: "",
};
