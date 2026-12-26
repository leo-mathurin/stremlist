import { useMemo } from "react";
import { useLocation } from "react-router";
import { parseConnectAnswer } from "../lib/connections";
import Configure from "./Configure";
import ConnectReturn from "./ConnectReturn";

/** `/configure`, which also receives the answer of a Provider connection. */
export default function ConfigureRoute() {
  const { hash } = useLocation();
  const answer = useMemo(() => parseConnectAnswer(hash), [hash]);
  if (answer) return <ConnectReturn answer={answer} />;
  return <Configure />;
}
