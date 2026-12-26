// Makes V8 return a burst's memory within a few seconds. V8 collects by itself once a program
// allocates little, but it first waits up to half a minute. The relay works in short bursts, so most
// of its life it would hold memory it no longer uses. These collections run only while the relay has
// little to do, so they do not slow requests down.
//
// V8 starts its first wait early and keeps that wait's length, so src/main.ts imports this module
// before any other.
import v8 from "node:v8"

v8.setFlagsFromString("--memory-reducer-delay-ms=1000")
v8.setFlagsFromString("--gc-memory-reducer-start-delay-ms=2000")
