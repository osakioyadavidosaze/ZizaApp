import { AuthScreen } from "@/components/auth-screen";
import { AppDownloads } from "@/components/app-downloads";

export default function HomePage() {
  return (
    <>
      <AuthScreen />
      <AppDownloads landing />
    </>
  );
}
