import { useEffect, useState } from "react";
import { api } from "../../lib/api";

export default function EntryComments({ typeSlug, entryId }) {
  const path = `/api/content/${encodeURIComponent(typeSlug)}/${encodeURIComponent(entryId)}/comments`;
  const [comments, setComments] = useState(null);
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const [posting, setPosting] = useState(false);

  useEffect(() => {
    let active = true;
    api.get(path).then((rows) => {
      if (active) setComments(rows);
    }).catch((err) => {
      if (active) setError(err.message);
    });
    return () => { active = false; };
  }, [path]);

  async function post() {
    setPosting(true);
    setError("");
    try {
      const comment = await api.post(path, { body: body.trim() });
      setComments((previous) => [comment, ...previous].slice(0, 100));
      setBody("");
    } catch (err) {
      setError(err.message);
    } finally {
      setPosting(false);
    }
  }

  return (
    <section className="su-card">
      <h2>Internal comments</h2>
      {error && <p role="alert">{error}</p>}
      {comments && <>
        <label>
          Add a comment
          <textarea value={body} onChange={(event) => setBody(event.target.value)} maxLength={4000} disabled={posting} />
        </label>
        <button className="su-btn primary" type="button" disabled={posting || !body.trim()} onClick={post}>
          {posting ? "Posting…" : "Post comment"}
        </button>
        {comments.length === 0 && <p>No comments yet.</p>}
        {comments.map((comment) => (
          <article key={comment.id}>
            <strong>{comment.author || "Administrator"}</strong>{" · "}
            <time dateTime={comment.created_at}>{new Date(comment.created_at).toLocaleString()}</time>
            <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{comment.body}</p>
          </article>
        ))}
      </>}
    </section>
  );
}
