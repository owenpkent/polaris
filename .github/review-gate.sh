# The rule behind the Reviewed status: the script .github/workflows/review-gate.yml runs, in a file
# of its own so that the workflow can run the copy on main whatever a pull request changes.
# Needs GH_TOKEN, REPO, PR, HEAD, and RUN_URL, and bash -eo pipefail, as Actions runs a step.
set_status() {
  echo "Reviewed: $1 ($2)"
  if ! gh api -X POST "repos/$REPO/statuses/$HEAD" -f state="$1" -f context=Reviewed \
    -f description="$2" -f target_url="$RUN_URL" > /dev/null; then
    # The write failed (a read-only token, as on a review of a pull request from a fork,
    # or an outage), so an earlier Reviewed=success may still stand. Fail the job: its
    # check is required too, and a failed check stays until this run is re-run, so
    # merging is blocked even then.
    echo "::error::Could not set the Reviewed status on $HEAD; an earlier value may still stand. Re-run this workflow once the status can be written."
    exit 1
  fi
}
# Read the reviews on their own, so a failed API call is reported as one and not as
# "no review". Ordered by submission time, never by id: a pending review gets its id
# when it is started, not when it is submitted. Submission times are whole seconds, so
# a request for changes anywhere in the newest second counts as the newest review.
# command-center/src/reviewGate.test.ts runs this script with a stand-in for gh.
if ! all=$(gh api --paginate "repos/$REPO/pulls/$PR/reviews" \
  --jq '.[] | select(.commit_id == env.HEAD) | select((.body // "") != "") | select(.state == "APPROVED" or .state == "COMMENTED" or .state == "CHANGES_REQUESTED") | "\(.submitted_at) \(.state) \(.user.login) \(.id)"'); then
  set_status error "Could not read the reviews from the GitHub API. Re-run this workflow."
  exit 1
fi
reviews=$(printf '%s\n' "$all" | sed '/^$/d' | LC_ALL=C sort)
echo "Reviews on $HEAD:"
echo "${reviews:-  none}"
if [ -z "$reviews" ]; then
  set_status failure "No review on the latest commit yet."
  exit 0
fi
newest=$(printf '%s\n' "$reviews" | tail -n 1 | cut -d' ' -f1)
if printf '%s\n' "$reviews" | awk -v t="$newest" '$1 == t && $2 == "CHANGES_REQUESTED" { found = 1 } END { exit !found }'; then
  set_status failure "The newest review on the latest commit requests changes."
  exit 0
fi
set_status success "Reviewed on the latest commit."
