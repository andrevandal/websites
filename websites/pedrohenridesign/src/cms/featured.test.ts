import { describe, expect, it } from "bun:test"
import { featuredFirst } from "./featured"

const post = (id: string, featured?: boolean | null) => ({
  id,
  data: { featured },
})
const ids = (posts: { id: string }[]) => posts.map(p => p.id)

describe("featuredFirst", () => {
  it("moves a featured post to the front and keeps the rest in order", () => {
    const posts = [post("a"), post("b"), post("c", true), post("d")]

    expect(ids(featuredFirst(posts))).toEqual(["c", "a", "b", "d"])
  })

  it("leads with the first featured post when several are featured", () => {
    const posts = [post("a"), post("b", true), post("c", true)]

    expect(ids(featuredFirst(posts))).toEqual(["b", "a", "c"])
  })

  it("keeps the order when none is featured or the first one is", () => {
    expect(
      ids(featuredFirst([post("a"), post("b", false), post("c", null)]))
    ).toEqual(["a", "b", "c"])
    expect(ids(featuredFirst([post("a", true), post("b")]))).toEqual(["a", "b"])
  })

  it("does not change the input", () => {
    const posts = [post("a"), post("b", true)]
    featuredFirst(posts)

    expect(ids(posts)).toEqual(["a", "b"])
  })
})
