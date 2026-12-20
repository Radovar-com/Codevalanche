> **Reviewer:** Could we handle an empty input explicitly? 🔍
>
> > **Author:** Agreed. The original implementation assumed at least one value:
> >
> > > **Original:**
> > > ```python
> > > def average(values):
> > >     return sum(values) / len(values)
> > > ```
> >
> > I’ll update it to:
> >
> > - Raise `ValueError` when `values` is empty.
> > - Add tests for empty input and a single value.
> >
> > 👍 Thanks for catching this.
>
> **Reviewer:** That makes the contract clear. Ready for another look once those changes land. ✅