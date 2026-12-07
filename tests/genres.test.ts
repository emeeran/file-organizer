import { describe, expect, it } from "vitest";
import { GENRES, classifyGenres } from "../src/main/genres";

describe("classifyGenres", () => {
  it("maps catalog subjects to the genre folders", () => {
    expect(classifyGenres(["Computers", "Programming Languages"])).toBe("Technology & Computing");
    expect(classifyGenres(["Health & Fitness", "Diet & Nutrition"])).toBe("Health & Fitness");
    expect(classifyGenres(["Fiction", "Fantasy"])).toBe("Romance & Fantasy");
  });

  it("does not let a bare word inside a phrase win", () => {
    expect(classifyGenres(["Science Fiction"])).toBe("Science Fiction");
    expect(classifyGenres(["Historical Fiction"])).toBe("Literary Fiction");
  });

  it("returns null when nothing matches, and only ever returns plain folder names", () => {
    expect(classifyGenres(["Mobilism", "Obras Gerais"])).toBeNull();
    expect(classifyGenres([])).toBeNull();
    for (const genre of Object.keys(GENRES)) expect(genre).toMatch(/^[A-Za-z &-]+$/);
  });
});
