import { useEffect, useState } from "react";
import { api, MovieInfo } from "./api";
import Welcome from "./screens/Welcome";
import Home from "./screens/Home";

type Screen = "loading" | "welcome" | "home";

export default function App() {
  const [screen, setScreen] = useState<Screen>("loading");
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [library, setLibrary] = useState<MovieInfo[]>([]);

  const refreshLibrary = () => api.library().then(setLibrary);

  useEffect(() => {
    api.streamBase().then(setBase).catch(() => setBase(""));
    refreshLibrary();
    api.getProfile().then((n) => {
      if (n) {
        setName(n);
        setScreen("home");
      } else {
        setScreen("welcome");
      }
    });
  }, []);

  async function saveName(n: string) {
    await api.setProfile(n);
    setName(n);
    setScreen("home");
  }

  if (screen === "loading") return <div className="splash" />;
  if (screen === "welcome") return <Welcome onDone={saveName} />;
  return (
    <Home
      name={name}
      base={base}
      library={library}
      onHost={() => {}}
      onJoin={() => {}}
      onImported={refreshLibrary}
    />
  );
}
